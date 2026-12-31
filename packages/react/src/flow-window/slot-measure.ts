import type { Exchange as ExchangeData } from '@ai-pier/core/timeline';
import {
  buildExchangeLayoutIndex,
  EXCHANGE_MARGIN_BOTTOM_PX,
  type ExchangeLayoutIndex,
} from './exchange-window-math.ts';

export interface ScrollAnchorSample {
  exchangeId: string;
  offsetFromViewportTop: number;
  scrollTopAtSample: number;
}

export interface SlotElementMeta {
  id: string;
  index: number;
}

/** Capture the top-most visible mounted exchange slot relative to `scroller` before a window shift. */
export function captureExchangeScrollAnchor(
  scroller: HTMLDivElement,
  slotElements: ReadonlyMap<HTMLElement, SlotElementMeta>,
): ScrollAnchorSample | null {
  const scrollerTop = scroller.getBoundingClientRect().top;
  let best: { id: string; index: number; offset: number } | null = null;
  for (const [el, meta] of slotElements) {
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
}

/**
 * Synchronously seed `measuredHeights` for any mounted exchange slots that have not yet been
 * measured by ResizeObserver. Returns a rebuilt `ExchangeLayoutIndex` when at least one slot
 * was newly measured, or `undefined` when all mounted slots were already cached (0 DOM reads).
 */
export function measureUnmeasuredExchangeSlots(
  slotElements: ReadonlyMap<HTMLElement, SlotElementMeta>,
  measuredHeights: Map<string, number>,
  exchanges: readonly ExchangeData[],
): ExchangeLayoutIndex | undefined {
  const count = exchanges.length;
  let updated = false;
  for (const [el, meta] of slotElements) {
    if (measuredHeights.has(meta.id)) continue;
    const rawHeight = el.getBoundingClientRect().height;
    if (rawHeight <= 0 || !Number.isFinite(rawHeight)) continue;
    const margin = meta.index < count - 1 ? EXCHANGE_MARGIN_BOTTOM_PX : 0;
    measuredHeights.set(meta.id, rawHeight + margin);
    updated = true;
  }
  if (!updated) return undefined;
  return buildExchangeLayoutIndex(exchanges, measuredHeights);
}

/** Resolve the exchange index matching `explicitPinnedIndex` or `pinnedMessageId`. */
export function findPinnedExchangeIndex(
  exchanges: readonly ExchangeData[],
  explicitPinnedIndex: number | undefined,
  pinnedMessageId: string | undefined,
): number | undefined {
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
}

/** Record ResizeObserver block sizes into `measuredHeights`, returning changed count and measurements. */
export function applySlotResizeEntries(
  entries: readonly ResizeObserverEntry[],
  slotElements: ReadonlyMap<HTMLElement, SlotElementMeta>,
  measuredHeights: Map<string, number>,
  totalExchanges: number,
): { changed: boolean; measurements: number } {
  let changed = false;
  let measurements = 0;
  for (const entry of entries) {
    const el = entry.target as HTMLElement;
    const meta = slotElements.get(el);
    if (!meta) continue;
    const rawHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
    if (rawHeight <= 0 || !Number.isFinite(rawHeight)) continue;
    measurements += 1;
    const margin = meta.index < totalExchanges - 1 ? EXCHANGE_MARGIN_BOTTOM_PX : 0;
    const measured = rawHeight + margin;
    const prev = measuredHeights.get(meta.id);
    if (prev !== undefined && Math.abs(prev - measured) < 0.5) continue;
    measuredHeights.set(meta.id, measured);
    changed = true;
  }
  return { changed, measurements };
}

/** Compensate any scrollTop drift for a captured exchange anchor after a virtualized slice shift. */
export function compensateScrollAnchorDrift(
  scroller: HTMLDivElement,
  saved: ScrollAnchorSample,
  idToElement: ReadonlyMap<string, HTMLElement>,
): void {
  const anchorEl = idToElement.get(saved.exchangeId);
  if (!anchorEl || !scroller.contains(anchorEl)) return;
  const currentOffset = anchorEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  const userScrollDelta = scroller.scrollTop - saved.scrollTopAtSample;
  const expectedOffset = saved.offsetFromViewportTop - userScrollDelta;
  const drift = currentOffset - expectedOffset;
  if (Math.abs(drift) >= 0.25 && Math.abs(drift) < 6000) {
    scroller.scrollTop = Math.max(0, scroller.scrollTop + drift);
  }
}
