import { useCallback, useEffect, useRef, useState } from 'react';
import { copyExcerptText, type MessageExcerpt } from './message-excerpt.ts';

export interface MessageActionBarProps {
  excerpt: MessageExcerpt;
  isEn: boolean;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
  onOpenSheet: (excerpt: MessageExcerpt) => void;
}

type CopyFeedback = 'copied' | 'error' | null;

function CopyIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m5 12 4 4L19 6" />
    </svg>
  );
}

function QuoteIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5" />
      <path d="M20 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5" />
    </svg>
  );
}

function ForwardIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m15 10 5-5-5-5" />
      <path d="M4 20v-7a4 4 0 0 1 4-4h12" />
    </svg>
  );
}

function MoreDotsIcon() {
  return (
    <svg
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="currentColor"
      stroke="none"
    >
      <circle cx="5" cy="12" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="19" cy="12" r="1.7" />
    </svg>
  );
}

export function MessageActionBar({
  excerpt,
  isEn,
  onQuote,
  onForward,
  onOpenSheet,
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
