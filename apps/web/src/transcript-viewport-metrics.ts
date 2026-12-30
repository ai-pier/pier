export const AUTO_LOAD_TOP_THRESHOLD_PX = 240;
export const NEAR_TRANSCRIPT_END_PX = 32;
export const SCROLLABLE_VIEWPORT_MIN_OVERFLOW_PX = 48;

export interface TranscriptAnchor {
  element?: HTMLElement;
  id?: string;
  offset: number;
  scrollHeight: number;
  scrollTop: number;
}

export interface ViewportMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function readViewportMetrics(viewport: HTMLElement): ViewportMetrics {
  return {
    scrollTop: viewport.scrollTop,
    scrollHeight: viewport.scrollHeight,
    clientHeight: viewport.clientHeight,
  };
}

export function isNearEndFromMetrics(metrics: ViewportMetrics): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < NEAR_TRANSCRIPT_END_PX;
}

export function isScrollableFromMetrics(metrics: ViewportMetrics): boolean {
  return metrics.scrollHeight - metrics.clientHeight > SCROLLABLE_VIEWPORT_MIN_OVERFLOW_PX;
}

export function nearTranscriptEnd(viewport: HTMLElement): boolean {
  return isNearEndFromMetrics(readViewportMetrics(viewport));
}

export function isTranscriptScrollable(viewport: HTMLElement): boolean {
  return isScrollableFromMetrics(readViewportMetrics(viewport));
}

/**
 * Keep the first visible message at the same offset when the transcript changes.
 * Uses binary search on large transcripts to avoid O(N) getBoundingClientRect() scans.
 */
export function visibleAnchor(
  viewport: HTMLElement,
  metrics?: ViewportMetrics,
): TranscriptAnchor | undefined {
  const m = metrics ?? readViewportMetrics(viewport);
  const edge = viewport.getBoundingClientRect().top;
  const nodes = viewport.querySelectorAll<HTMLElement>('[data-message-id]');
  const count = nodes.length;
  let anchor: { element: HTMLElement; id: string; offset: number } | undefined;

  if (count > 0) {
    let startIdx = 0;
    if (count > 64) {
      let lo = 0;
      let hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        let probe = mid;
        let rect = nodes[probe].getBoundingClientRect();
        while (rect.height === 0 && probe + 1 < hi) {
          probe += 1;
          rect = nodes[probe].getBoundingClientRect();
        }
        if (rect.height === 0) {
          hi = mid;
          continue;
        }
        if (rect.bottom <= edge) {
          lo = probe + 1;
        } else {
          hi = mid;
        }
      }
      startIdx = Math.max(0, lo - 2);
    }

    for (let i = startIdx; i < count; i += 1) {
      const element = nodes[i];
      const rect = element.getBoundingClientRect();
      if (!rect.height || rect.bottom <= edge) continue;
      const id = element.dataset.messageId;
      if (!id) continue;
      const current = { element, id, offset: rect.top - edge };
      if (rect.top > edge) {
        const picked = anchor ?? current;
        return {
          ...picked,
          scrollHeight: m.scrollHeight,
          scrollTop: m.scrollTop,
        };
      }
      anchor = current;
    }
  }

  if (anchor) {
    return {
      ...anchor,
      scrollHeight: m.scrollHeight,
      scrollTop: m.scrollTop,
    };
  }
  if (m.scrollHeight > 0) {
    return {
      offset: 0,
      scrollHeight: m.scrollHeight,
      scrollTop: m.scrollTop,
    };
  }
  return undefined;
}

export function computeRestoredScrollTop(
  viewport: HTMLElement,
  metrics: ViewportMetrics,
  follow: boolean,
  anchor: TranscriptAnchor | undefined,
): number | undefined {
  const before = metrics.scrollTop;
  const maxScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  if (follow) {
    if (Math.abs(maxScrollTop - before) >= 0.5) {
      return maxScrollTop;
    }
    return undefined;
  }
  if (!anchor) return undefined;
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
      return Math.max(0, before + delta);
    }
    return undefined;
  }
  const heightDelta = metrics.scrollHeight - anchor.scrollHeight;
  if (Math.abs(heightDelta) >= 0.5) {
    return Math.max(0, anchor.scrollTop + heightDelta);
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
  metrics?: ViewportMetrics,
): boolean {
  const m = metrics ?? readViewportMetrics(viewport);
  const nextTop = computeRestoredScrollTop(viewport, m, follow, anchor);
  if (nextTop === undefined) return false;
  viewport.scrollTop = nextTop;
  return Math.abs(nextTop - m.scrollTop) >= 0.5;
}
