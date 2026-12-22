import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { copyExcerptText, type MessageExcerpt } from './message-excerpt.ts';
import {
  CopyIcon,
  ForwardIcon,
  PluginActionGlyph,
  QuoteIcon,
  SelectListIcon,
} from './MessageActionIcons.tsx';
import { acquireBodyScrollLock } from './scroll-lock.ts';
import type { MessageActionsResolver } from './TextSelectionActionPopover.tsx';

export interface MessageActionSheetProps {
  excerpt: MessageExcerpt | null;
  isEn: boolean;
  onClose(): void;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
  onEnterMultiSelect?: (excerpt: MessageExcerpt) => void;
  resolveMessageActions?: MessageActionsResolver;
}

export function MessageActionSheet({
  excerpt,
  isEn,
  onClose,
  onQuote,
  onForward,
  onEnterMultiSelect,
  resolveMessageActions,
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
  const pluginActions = resolveMessageActions?.([excerpt], 'single', onClose) ?? [];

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
            <CopyIcon size={17} />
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
              <QuoteIcon size={17} />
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
              <ForwardIcon size={17} />
              <span>{isEn ? 'Forward to session…' : '转发到其他会话…'}</span>
            </button>
          )}
          {onEnterMultiSelect && (
            <button
              type="button"
              className="flow-msg-sheet-item"
              data-testid="message-sheet-select"
              onClick={() => {
                const target = excerpt;
                onClose();
                onEnterMultiSelect(target);
              }}
            >
              <SelectListIcon size={17} />
              <span>{isEn ? 'Select messages' : '多选消息'}</span>
            </button>
          )}
          {pluginActions.map((item) => (
            <button
              key={item.id}
              type="button"
              className={
                'flow-msg-sheet-item' +
                (item.tone === 'primary'
                  ? ' is-primary'
                  : item.tone === 'danger'
                    ? ' is-danger'
                    : '')
              }
              data-testid={`message-sheet-plugin-${item.id}`}
              title={item.title ?? item.label}
              disabled={item.disabled}
              onClick={() => {
                onClose();
                void item.onSelect();
              }}
            >
              <PluginActionGlyph name={item.icon} size={17} />
              <span>{item.label}</span>
            </button>
          ))}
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
