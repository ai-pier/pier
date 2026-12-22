import type { MessageExcerpt } from './message-excerpt.ts';

export interface SelectionRectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface SelectionPopoverPosition {
  top: number;
  left: number;
  placement: 'above' | 'below';
}

export interface ExtractedSelectionState {
  excerpt: MessageExcerpt;
  rect: SelectionRectLike;
}

const EXCLUDED_SELECTION_SELECTOR = [
  '.flow-msg-actions',
  '.flow-msg-mobile-bar',
  '.flow-msg-select-box',
  '.flow-msg-selection-popover',
  '.flow-user-meta',
  'input',
  'textarea',
  'select',
  '[role="dialog"]',
  '[role="toolbar"]',
].join(', ');

function nodeToElement(node: Node | null): HTMLElement | null {
  if (!node) return null;
  if (node instanceof HTMLElement) return node;
  return node.parentElement;
}

function findSelectableMessageElement(
  node: Node | null,
  container: HTMLElement,
): HTMLElement | null {
  const el = nodeToElement(node);
  if (!el || !container.contains(el)) return null;
  if (el.closest(EXCLUDED_SELECTION_SELECTOR)) return null;
  const article = el.closest<HTMLElement>('[data-selectable-message="true"][data-message-id]');
  if (!article || !container.contains(article)) return null;
  const role = article.getAttribute('data-role');
  if (role !== 'user' && role !== 'assistant') return null;
  return article;
}

function readRangeRect(range: Range): SelectionRectLike | null {
  const bounding = range.getBoundingClientRect();
  if (bounding.width > 0 || bounding.height > 0) {
    return {
      top: bounding.top,
      bottom: bounding.bottom,
      left: bounding.left,
      right: bounding.right,
      width: bounding.width,
      height: bounding.height,
    };
  }
  const firstClient = range.getClientRects()[0];
  if (!firstClient || (firstClient.width === 0 && firstClient.height === 0)) return null;
  return {
    top: firstClient.top,
    bottom: firstClient.bottom,
    left: firstClient.left,
    right: firstClient.right,
    width: firstClient.width,
    height: firstClient.height,
  };
}

/**
 * Inspect the browser's current text selection and extract a clean partial
 * `MessageExcerpt` if and only if the selection starts and ends inside
 * selectable message content within `container`.
 */
export function extractSelectionExcerptFromDom(
  container: HTMLElement | null,
  sessionId: string,
  selection: Selection | null = typeof window !== 'undefined' ? window.getSelection() : null,
): ExtractedSelectionState | null {
  if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const text = selection.toString().trim();
  if (!text) return null;

  const range = selection.getRangeAt(0);
  const startMsg = findSelectableMessageElement(range.startContainer, container);
  const endMsg = findSelectableMessageElement(range.endContainer, container);
  if (!startMsg || !endMsg) return null;

  const rect = readRangeRect(range);
  if (!rect) return null;

  const messageIds: string[] = [];
  if (startMsg === endMsg) {
    const id = startMsg.getAttribute('data-message-id');
    if (id) messageIds.push(id);
  } else {
    const candidates = container.querySelectorAll<HTMLElement>(
      '[data-selectable-message="true"][data-message-id]',
    );
    for (const candidate of candidates) {
      try {
        if (range.intersectsNode(candidate)) {
          const id = candidate.getAttribute('data-message-id');
          if (id && !messageIds.includes(id)) messageIds.push(id);
        }
      } catch {
        // Ignore detached node edge cases.
      }
    }
    if (!messageIds.length) {
      const startId = startMsg.getAttribute('data-message-id');
      const endId = endMsg.getAttribute('data-message-id');
      if (startId) messageIds.push(startId);
      if (endId && endId !== startId) messageIds.push(endId);
    }
  }

  if (!messageIds.length) return null;
  const startRole = startMsg.getAttribute('data-role') === 'user' ? 'user' : 'assistant';

  return {
    excerpt: {
      sessionId,
      messageIds,
      role: startRole,
      text,
      isPartialSelection: true,
    },
    rect,
  };
}

/**
 * Compute viewport-clamped fixed coordinates for the selection action popover.
 * Prefers below on narrow touch viewports (to avoid OS text selection toolbars)
 * and above on desktop, flipping automatically when edge space is insufficient.
 */
export function computeSelectionPopoverPosition(
  selectionRect: SelectionRectLike,
  popoverSize: { width: number; height: number },
  viewport: { width: number; height: number },
  options: { margin?: number; gap?: number; preferBelow?: boolean } = {},
): SelectionPopoverPosition {
  const margin = options.margin ?? 10;
  const gap = options.gap ?? 8;
  const preferBelow = options.preferBelow ?? viewport.width <= 760;

  const centerX = selectionRect.left + selectionRect.width / 2;
  const maxLeft = Math.max(margin, viewport.width - popoverSize.width - margin);
  const left = Math.min(Math.max(margin, centerX - popoverSize.width / 2), maxLeft);

  const aboveTop = selectionRect.top - popoverSize.height - gap;
  const belowTop = selectionRect.bottom + gap;
  const fitsAbove = aboveTop >= margin;
  const fitsBelow = belowTop + popoverSize.height <= viewport.height - margin;

  let placement: 'above' | 'below';
  let rawTop: number;
  if (preferBelow) {
    if (fitsBelow || !fitsAbove) {
      placement = 'below';
      rawTop = belowTop;
    } else {
      placement = 'above';
      rawTop = aboveTop;
    }
  } else if (fitsAbove || !fitsBelow) {
    placement = 'above';
    rawTop = aboveTop;
  } else {
    placement = 'below';
    rawTop = belowTop;
  }

  const maxTop = Math.max(margin, viewport.height - popoverSize.height - margin);
  const top = Math.min(Math.max(margin, rawTop), maxTop);
  return { top, left, placement };
}
