import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { acquireBodyScrollLock } from '../../../../packages/react/src/flow/scroll-lock.ts';
import { focusInputIfDesktop } from '../../../../packages/react/src/primitives/focus-guard.ts';
import type { MattersClient } from '../client.ts';
import { matterLimits, matterMemoryKeyPattern } from '../model.ts';
import { Icon } from './Icon.tsx';
import type { SavedMemoryToastState, SaveMemoryDraft } from './message-memory-action.ts';
import { sanitizeErrorReason } from './web-errors.ts';

export function SaveMessageMemoryModal({
  client,
  draft,
  isEn,
  onClose,
  onSaved,
}: {
  client: MattersClient;
  draft: SaveMemoryDraft;
  isEn: boolean;
  onClose(): void;
  onSaved(result: {
    matterId: string;
    matterTitle: string;
    key: string;
    title: string;
  }): Promise<void> | void;
}) {
  const titleId = useId();
  const titleInputRef = useRef<HTMLInputElement>(null);
  const pressOnBackdrop = useRef(false);
  const submittingRef = useRef(false);

  const [key, setKey] = useState(draft.initialKey);
  const [title, setTitle] = useState(draft.initialTitle);
  const [content, setContent] = useState(draft.initialContent);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  submittingRef.current = submitting;

  useEffect(() => {
    setKey(draft.initialKey);
    setTitle(draft.initialTitle);
    setContent(draft.initialContent);
    setErrorText(null);
    setSubmitting(false);
    const timer = setTimeout(() => focusInputIfDesktop(titleInputRef.current), 0);
    return () => clearTimeout(timer);
  }, [draft]);

  useEffect(() => {
    const releaseLock = acquireBodyScrollLock();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submittingRef.current) {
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
  }, [onClose]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (submittingRef.current) return;
    setErrorText(null);

    const normalizedKey = key.trim().toLowerCase();
    const trimmedTitle = title.trim();
    const trimmedContent = content.trim();

    if (!matterMemoryKeyPattern.test(normalizedKey)) {
      setErrorText(
        isEn
          ? 'Memory key must start with a-z/0-9 and only contain lowercase letters, digits, ".", "_", or "-" (max 64 chars).'
          : '记忆键须以小写字母或数字开头，仅允许小写字母、数字、"."、"_"、"-"（最多 64 字）。',
      );
      return;
    }
    if (!trimmedTitle) {
      setErrorText(isEn ? 'Title is required.' : '请填写记忆标题。');
      return;
    }
    if (trimmedTitle.length > matterLimits.memoryTitleChars) {
      setErrorText(
        isEn
          ? `Title exceeds ${matterLimits.memoryTitleChars} characters.`
          : `标题不能超过 ${matterLimits.memoryTitleChars} 字。`,
      );
      return;
    }
    if (!trimmedContent) {
      setErrorText(isEn ? 'Content cannot be empty.' : '请填写记忆正文。');
      return;
    }
    if (trimmedContent.length > matterLimits.memoryContentChars) {
      setErrorText(
        isEn
          ? `Content exceeds ${matterLimits.memoryContentChars.toLocaleString()} characters.`
          : `正文不能超过 ${matterLimits.memoryContentChars.toLocaleString()} 字。`,
      );
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const saved = await client.upsertMatterMemory(draft.matterId, {
        key: normalizedKey,
        title: trimmedTitle,
        content: trimmedContent,
        updatedBy: 'web',
      });
      submittingRef.current = false;
      setSubmitting(false);
      await onSaved({
        matterId: draft.matterId,
        matterTitle: draft.matterTitle,
        key: saved.key,
        title: saved.title,
      });
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      setErrorText(sanitizeErrorReason(err, isEn));
    }
  }

  if (typeof document === 'undefined') return null;

  const badgeText =
    draft.selectionKind === 'multi'
      ? isEn
        ? `${draft.excerptCount} selected messages`
        : `合并 ${draft.excerptCount} 条消息`
      : draft.selectionKind === 'partial'
        ? isEn
          ? 'Selected excerpt'
          : '局部划选片段'
        : isEn
          ? 'Single message'
          : '单条消息';

  return createPortal(
    <div
      className="matter-save-mem-backdrop"
      data-testid="save-memory-backdrop"
      onPointerDown={(event) => {
        pressOnBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const hit = event.target === event.currentTarget && pressOnBackdrop.current;
        pressOnBackdrop.current = false;
        if (hit && !submitting) onClose();
      }}
    >
      <div
        className="matter-save-mem-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="save-memory-modal"
      >
        <div className="matter-save-mem-grabber" aria-hidden="true" />
        <header className="matter-save-mem-head">
          <div className="matter-save-mem-head-copy">
            <h2 id={titleId} className="matter-save-mem-title">
              {isEn ? 'Save to Shared Memory' : '沉淀进本事项共享记忆'}
            </h2>
            <p className="matter-save-mem-sub">
              <span>{draft.matterTitle}</span>
              <span aria-hidden="true">·</span>
              <span>{badgeText}</span>
            </p>
          </div>
          <button
            type="button"
            className="matter-save-mem-close"
            data-testid="save-memory-close"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={submitting}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <form className="matter-save-mem-form" onSubmit={(event) => void handleSubmit(event)}>
          <div className="matter-save-mem-body">
            <label className="matter-save-mem-field">
              <span>{isEn ? 'Memory key' : '记忆键（Key）'}</span>
              <input
                type="text"
                value={key}
                maxLength={64}
                disabled={submitting}
                data-testid="save-memory-key-input"
                placeholder="note-summary"
                onChange={(event) => setKey(event.target.value)}
              />
            </label>

            <label className="matter-save-mem-field">
              <span>{isEn ? 'Title' : '标题'}</span>
              <input
                ref={titleInputRef}
                type="text"
                value={title}
                maxLength={matterLimits.memoryTitleChars}
                disabled={submitting}
                data-testid="save-memory-title-input"
                placeholder={isEn ? 'Concise summary…' : '一句话概括要点…'}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>

            <label className="matter-save-mem-field">
              <span>{isEn ? 'Content' : '记忆正文'}</span>
              <textarea
                rows={6}
                value={content}
                disabled={submitting}
                data-testid="save-memory-content-input"
                onChange={(event) => setContent(event.target.value)}
              />
            </label>

            {errorText && (
              <div className="matter-save-mem-error" role="alert" data-testid="save-memory-error">
                {errorText}
              </div>
            )}
          </div>

          <footer className="matter-save-mem-footer">
            <button
              type="button"
              className="matter-save-mem-btn"
              data-testid="save-memory-cancel"
              disabled={submitting}
              onClick={onClose}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="submit"
              className="matter-save-mem-btn is-primary"
              data-testid="save-memory-submit"
              disabled={submitting}
            >
              {submitting
                ? isEn
                  ? 'Saving…'
                  : '保存中…'
                : isEn
                  ? 'Save to Shared Memory'
                  : '保存至共享记忆'}
            </button>
          </footer>
        </form>
      </div>
    </div>,
    document.body,
  );
}

export function SavedMemoryToast({
  toast,
  isEn,
  onOpenMemory,
  onDismiss,
}: {
  toast: SavedMemoryToastState;
  isEn: boolean;
  onOpenMemory(matterId: string): void;
  onDismiss(): void;
}) {
  const message = isEn
    ? `Saved "${toast.memoryTitle}" to "${toast.matterTitle}" memory`
    : `已沉淀「${toast.memoryTitle}」至「${toast.matterTitle}」共享记忆`;

  return (
    <div
      key={toast.id}
      className="matter-quick-promote-toast"
      role="status"
      aria-live="polite"
      data-testid="matter-saved-memory-toast"
      data-matter-id={toast.matterId}
      data-memory-key={toast.memoryKey}
    >
      <span className="matter-quick-promote-toast-icon" aria-hidden="true">
        <Icon name="check" size={14} />
      </span>
      <p className="matter-quick-promote-toast-msg" data-testid="matter-saved-memory-toast-msg">
        {message}
      </p>
      <div className="matter-quick-promote-toast-actions">
        <button
          type="button"
          className="matter-quick-promote-toast-btn is-primary"
          data-testid="matter-saved-memory-open"
          onClick={() => {
            onDismiss();
            onOpenMemory(toast.matterId);
          }}
        >
          {isEn ? 'View Memory' : '查看记忆'}
        </button>
        <button
          type="button"
          className="matter-quick-promote-toast-close"
          data-testid="matter-saved-memory-close"
          aria-label={isEn ? 'Dismiss' : '关闭'}
          title={isEn ? 'Dismiss' : '关闭'}
          onClick={onDismiss}
        >
          <Icon name="close" size={13} />
        </button>
      </div>
    </div>
  );
}
