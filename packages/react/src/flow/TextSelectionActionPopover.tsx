import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { MessageActionItem, MessageSelectionKind } from '@ai-pier/core/plugin';
import type { MessageExcerpt } from './message-excerpt.ts';
import { ForwardIcon, PluginActionGlyph, QuoteIcon } from './MessageActionIcons.tsx';
import {
  computeSelectionPopoverPosition,
  extractSelectionExcerptFromDom,
  type ExtractedSelectionState,
  type SelectionPopoverPosition,
} from './selection-excerpt.ts';

export type MessageActionsResolver = (
  excerpts: readonly MessageExcerpt[],
  selectionKind: MessageSelectionKind,
  close: () => void,
) => readonly MessageActionItem[];

export interface TextSelectionActionPopoverProps {
  containerRef: RefObject<HTMLDivElement | null>;
  sessionId: string;
  enabled: boolean;
  isEn: boolean;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
  resolveMessageActions?: MessageActionsResolver;
}

function clearBrowserSelection() {
  if (typeof window === 'undefined') return;
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    // Ignore browser selection clear errors.
  }
}

export function TextSelectionActionPopover({
  containerRef,
  sessionId,
  enabled,
  isEn,
  onQuote,
  onForward,
  resolveMessageActions,
}: TextSelectionActionPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const pressingPopoverRef = useRef(false);
  const [active, setActive] = useState<ExtractedSelectionState | null>(null);
  const [position, setPosition] = useState<SelectionPopoverPosition | null>(null);

  const dismiss = useCallback((clearSelection = false) => {
    pressingPopoverRef.current = false;
    setActive(null);
    setPosition(null);
    if (clearSelection) clearBrowserSelection();
  }, []);

  const syncSelection = useCallback(() => {
    if (!enabled) {
      setActive(null);
      return;
    }
    if (pressingPopoverRef.current) return;
    const next = extractSelectionExcerptFromDom(containerRef.current, sessionId);
    setActive(next);
  }, [containerRef, enabled, sessionId]);

  useEffect(() => {
    if (!enabled) {
      pressingPopoverRef.current = false;
      setActive(null);
      setPosition(null);
      return;
    }
    const container = containerRef.current;
    const onSelectionChange = () => syncSelection();
    const onPointerUp = () => {
      // Allow browser selection to finalize after pointerup.
      queueMicrotask(syncSelection);
    };
    const onKeyUp = () => syncSelection();
    const syncVisibleSelection = () => {
      if (pressingPopoverRef.current) return;
      const next = extractSelectionExcerptFromDom(container, sessionId);
      if (
        !next ||
        typeof window === 'undefined' ||
        next.rect.bottom <= 0 ||
        next.rect.top >= window.innerHeight
      ) {
        setActive(null);
        return;
      }
      setActive(next);
    };
    const onScroll = (event: Event) => {
      if (pressingPopoverRef.current) return;
      const target = event.target;
      if (
        target === document ||
        target === window ||
        (target instanceof Node &&
          container &&
          (target.contains(container) || container.contains(target)))
      ) {
        syncVisibleSelection();
      }
    };
    const onResize = () => syncVisibleSelection();
    const onPointerDownDoc = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) {
        pressingPopoverRef.current = true;
        return;
      }
      pressingPopoverRef.current = false;
      if (target && container?.contains(target)) return;
      setActive(null);
    };
    const onWindowPointerEnd = () => {
      if (pressingPopoverRef.current) {
        queueMicrotask(() => {
          pressingPopoverRef.current = false;
        });
      }
    };

    document.addEventListener('selectionchange', onSelectionChange);
    container?.addEventListener('pointerup', onPointerUp);
    container?.addEventListener('keyup', onKeyUp);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    document.addEventListener('pointerdown', onPointerDownDoc, true);
    window.addEventListener('pointerup', onWindowPointerEnd, true);
    window.addEventListener('pointercancel', onWindowPointerEnd, true);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      container?.removeEventListener('pointerup', onPointerUp);
      container?.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('pointerdown', onPointerDownDoc, true);
      window.removeEventListener('pointerup', onWindowPointerEnd, true);
      window.removeEventListener('pointercancel', onWindowPointerEnd, true);
    };
  }, [containerRef, enabled, syncSelection]);

  useEffect(() => {
    setActive(null);
    setPosition(null);
  }, [sessionId]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, dismiss]);

  const pluginActions = active
    ? (resolveMessageActions?.([active.excerpt], 'partial', () => dismiss(true)) ?? [])
    : [];
  const hasAnyAction = Boolean(onQuote || onForward || pluginActions.length > 0);

  useLayoutEffect(() => {
    if (!active || !hasAnyAction || typeof window === 'undefined') {
      setPosition(null);
      return;
    }
    const el = popoverRef.current;
    const rect = el?.getBoundingClientRect();
    const size = {
      width: rect && rect.width > 0 ? rect.width : 220,
      height: rect && rect.height > 0 ? rect.height : 40,
    };
    setPosition(
      computeSelectionPopoverPosition(active.rect, size, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    );
  }, [active, hasAnyAction, pluginActions.length]);

  if (!active || !hasAnyAction || typeof document === 'undefined') return null;

  const style = position
    ? { top: `${Math.round(position.top)}px`, left: `${Math.round(position.left)}px` }
    : { top: '-9999px', left: '-9999px', visibility: 'hidden' as const };

  return createPortal(
    <div
      ref={popoverRef}
      data-pier-ui=""
      data-testid="text-selection-popover"
      data-placement={position?.placement}
      className="flow-msg-selection-popover"
      role="toolbar"
      aria-label={isEn ? 'Selection actions' : '选区操作'}
      style={style}
      onPointerDown={(event) => {
        pressingPopoverRef.current = true;
        event.preventDefault();
      }}
      onMouseDown={(event) => {
        pressingPopoverRef.current = true;
        event.preventDefault();
      }}
    >
      {onQuote && (
        <button
          type="button"
          className="flow-msg-selection-btn"
          data-testid="selection-action-quote"
          onClick={() => {
            const excerpt = active.excerpt;
            dismiss(true);
            onQuote(excerpt);
          }}
        >
          <QuoteIcon size={13} />
          <span>{isEn ? 'Quote selection' : '引用选区'}</span>
        </button>
      )}
      {onForward && (
        <button
          type="button"
          className="flow-msg-selection-btn"
          data-testid="selection-action-forward"
          onClick={() => {
            const excerpt = active.excerpt;
            dismiss(true);
            onForward(excerpt);
          }}
        >
          <ForwardIcon size={13} />
          <span>{isEn ? 'Forward selection' : '转发选区'}</span>
        </button>
      )}
      {pluginActions.map((item) => (
        <button
          key={item.id}
          type="button"
          className={
            'flow-msg-selection-btn' +
            (item.tone === 'primary' ? ' is-primary' : item.tone === 'danger' ? ' is-danger' : '')
          }
          data-testid={`selection-plugin-action-${item.id}`}
          title={item.title ?? item.label}
          disabled={item.disabled}
          onClick={() => {
            dismiss(true);
            void item.onSelect();
          }}
        >
          <PluginActionGlyph name={item.icon} size={13} />
          <span>{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
