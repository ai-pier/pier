import { useCallback, useEffect, useRef, useState } from 'react';
import { copyExcerptText, type MessageExcerpt } from './message-excerpt.ts';
import {
  CheckIcon,
  CopyIcon,
  ForwardIcon,
  MoreDotsIcon,
  PluginActionGlyph,
  QuoteIcon,
  SelectListIcon,
} from './MessageActionIcons.tsx';
import type { MessageActionsResolver } from './TextSelectionActionPopover.tsx';

export interface MessageActionBarProps {
  excerpt: MessageExcerpt;
  isEn: boolean;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
  onEnterMultiSelect?: (excerpt: MessageExcerpt) => void;
  onOpenSheet: (excerpt: MessageExcerpt) => void;
  resolveMessageActions?: MessageActionsResolver;
}

type CopyFeedback = 'copied' | 'error' | null;

const noop = () => {};

export function MessageActionBar({
  excerpt,
  isEn,
  onQuote,
  onForward,
  onEnterMultiSelect,
  onOpenSheet,
  resolveMessageActions,
}: MessageActionBarProps) {
  const [feedback, setFeedback] = useState<CopyFeedback>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(async () => {
    const result = await copyExcerptText(excerpt.text);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    setFeedback(result.ok ? 'copied' : 'error');
    timerRef.current = setTimeout(() => {
      setFeedback(null);
      timerRef.current = null;
    }, 1800);
  }, [excerpt.text]);

  const copyLabel =
    feedback === 'copied'
      ? isEn
        ? 'Copied'
        : '已复制'
      : feedback === 'error'
        ? isEn
          ? 'Copy failed'
          : '复制失败'
        : isEn
          ? 'Copy'
          : '复制';

  const quoteLabel = isEn ? 'Quote' : '引用';
  const forwardLabel = isEn ? 'Forward' : '转发';
  const selectLabel = isEn ? 'Select' : '多选';
  const pluginActions = resolveMessageActions?.([excerpt], 'single', noop) ?? [];

  return (
    <>
      <div
        className="flow-msg-actions"
        role="toolbar"
        aria-label={isEn ? 'Message actions' : '消息操作'}
        data-testid="message-action-bar"
        data-feedback={feedback ?? undefined}
      >
        <div className="flow-msg-actions-pill">
          <button
            type="button"
            className={
              'flow-msg-action-btn' +
              (feedback === 'copied' ? ' is-copied' : feedback === 'error' ? ' is-error' : '')
            }
            data-testid="message-action-copy"
            title={copyLabel}
            aria-label={copyLabel}
            onClick={() => void handleCopy()}
          >
            {feedback === 'copied' ? <CheckIcon /> : <CopyIcon />}
            <span>{copyLabel}</span>
          </button>
          {onQuote && (
            <button
              type="button"
              className="flow-msg-action-btn"
              data-testid="message-action-quote"
              title={quoteLabel}
              aria-label={quoteLabel}
              onClick={() => onQuote(excerpt)}
            >
              <QuoteIcon />
              <span>{quoteLabel}</span>
            </button>
          )}
          {onForward && (
            <button
              type="button"
              className="flow-msg-action-btn"
              data-testid="message-action-forward"
              title={forwardLabel}
              aria-label={forwardLabel}
              onClick={() => onForward(excerpt)}
            >
              <ForwardIcon />
              <span>{forwardLabel}</span>
            </button>
          )}
          {onEnterMultiSelect && (
            <button
              type="button"
              className="flow-msg-action-btn"
              data-testid="message-action-select"
              title={selectLabel}
              aria-label={selectLabel}
              onClick={() => onEnterMultiSelect(excerpt)}
            >
              <SelectListIcon />
              <span>{selectLabel}</span>
            </button>
          )}
          {pluginActions.length > 0 && (
            <span className="flow-msg-actions-divider" aria-hidden="true" />
          )}
          {pluginActions.map((item) => (
            <button
              key={item.id}
              type="button"
              className={
                'flow-msg-action-btn' +
                (item.tone === 'primary'
                  ? ' is-primary'
                  : item.tone === 'danger'
                    ? ' is-danger'
                    : '')
              }
              data-testid={`message-action-plugin-${item.id}`}
              title={item.title ?? item.label}
              aria-label={item.title ?? item.label}
              disabled={item.disabled}
              onClick={() => void item.onSelect()}
            >
              <PluginActionGlyph name={item.icon} size={13} />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="flow-msg-mobile-bar">
        <button
          type="button"
          className="flow-msg-mobile-trigger"
          data-testid="message-action-trigger"
          aria-label={isEn ? 'Message actions' : '消息操作'}
          title={isEn ? 'Message actions' : '消息操作'}
          onClick={() => onOpenSheet(excerpt)}
        >
          <MoreDotsIcon />
        </button>
      </div>
    </>
  );
}
