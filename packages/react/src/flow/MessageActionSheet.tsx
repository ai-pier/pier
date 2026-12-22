import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { copyExcerptText, type MessageExcerpt } from './message-excerpt.ts';
import { acquireBodyScrollLock } from './scroll-lock.ts';

export interface MessageActionSheetProps {
  excerpt: MessageExcerpt | null;
  isEn: boolean;
  onClose(): void;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
}

function SheetCopyIcon() {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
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

function SheetQuoteIcon() {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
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

function SheetForwardIcon() {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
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

export function MessageActionSheet({
  excerpt,
  isEn,
  onClose,
  onQuote,
  onForward,
}: MessageActionSheetProps) {
  const titleId = useId();
  const [copyError, setCopyError] = useState<string | null>(null);
  const pressOnBackdrop = useRef(false);

  useEffect(() => {
    setCopyError(null);
  }, [excerpt]);

  useEffect(() => {
    if (!excerpt) return;
    const releaseLock = acquireBodyScrollLock();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      releaseLock();
    };
  }, [excerpt, onClose]);

  const handleCopy = useCallback(async () => {
    if (!excerpt) return;
    setCopyError(null);
    const result = await copyExcerptText(excerpt.text);
    if (result.ok) {
      onClose();
      return;
    }
    setCopyError(isEn ? `Failed to copy: ${result.error}` : `复制失败：${result.error}`);
  }, [excerpt, isEn, onClose]);

  if (!excerpt || typeof document === 'undefined') return null;

  const roleLabel =
    excerpt.role === 'user'
      ? isEn
        ? 'User message'
        : '用户消息'
      : isEn
        ? 'Assistant reply'
        : '助手回复';
  const preview = excerpt.text.replace(/\s+/g, ' ').trim();

  return createPortal(
    <div
      className="flow-msg-sheet-backdrop"
      data-pier-ui=""
      data-testid="message-action-sheet-backdrop"
      onPointerDown={(event) => {
        pressOnBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const hit = event.target === event.currentTarget && pressOnBackdrop.current;
        pressOnBackdrop.current = false;
        if (hit) onClose();
      }}
    >
      <div
        className="flow-msg-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="message-action-sheet"
      >
        <div className="flow-msg-sheet-grabber" aria-hidden="true" />
        <div className="flow-msg-sheet-head">
          <h2 id={titleId} className="flow-msg-sheet-title">
            {roleLabel}
          </h2>
          {preview && <p className="flow-msg-sheet-preview">{preview}</p>}
        </div>
        {copyError && (
          <div className="flow-msg-sheet-error" role="alert" data-testid="message-sheet-error">
            {copyError}
          </div>
        )}
        <div className="flow-msg-sheet-list">
          <button
            type="button"
            className="flow-msg-sheet-item"
            data-testid="message-sheet-copy"
            onClick={() => void handleCopy()}
          >
            <SheetCopyIcon />
            <span>{isEn ? 'Copy message' : '复制整条消息'}</span>
          </button>
          {onQuote && (
            <button
              type="button"
              className="flow-msg-sheet-item"
              data-testid="message-sheet-quote"
              onClick={() => {
                const target = excerpt;
                onClose();
                onQuote(target);
              }}
            >
              <SheetQuoteIcon />
              <span>{isEn ? 'Quote to input' : '引用到输入框'}</span>
            </button>
          )}
          {onForward && (
            <button
              type="button"
              className="flow-msg-sheet-item"
              data-testid="message-sheet-forward"
              onClick={() => {
                const target = excerpt;
                onClose();
                onForward(target);
              }}
            >
              <SheetForwardIcon />
              <span>{isEn ? 'Forward to session…' : '转发到其他会话…'}</span>
            </button>
          )}
        </div>
        <div className="flow-msg-sheet-footer">
          <button
            type="button"
            className="flow-msg-sheet-cancel"
            data-testid="message-sheet-cancel"
            onClick={onClose}
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
