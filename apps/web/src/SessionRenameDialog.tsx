import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { sessionTitleLimits, type Session } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import { problem } from './environment.ts';
import { pierKeys } from './pier-cache.ts';

const normalizeDraft = (value: string) =>
  value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function SessionRenameDialog({
  client,
  session,
  close,
}: {
  client: PierClient;
  session: Session;
  close(): void;
}) {
  const { isEn, pick } = useLocale();
  const cache = useQueryClient();
  const [title, setTitle] = useState(session.title ?? '');
  const [localError, setLocalError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [session.id]);

  const renameMutation = useMutation({
    mutationFn: (nextTitle: string | null) => client.renameSession(session.id, nextTitle),
    onSuccess: async () => {
      await Promise.allSettled([
        cache.invalidateQueries({ queryKey: pierKeys.catalog }),
        cache.invalidateQueries({ queryKey: pierKeys.session(session.id) }),
      ]);
      close();
    },
  });

  const pending = renameMutation.isPending;
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !pending) close();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, pending]);

  const normalized = normalizeDraft(title);
  const maxChars = sessionTitleLimits.maxChars;
  const overLimit = normalized.length > maxChars;
  const errorText = localError || (renameMutation.error ? problem(renameMutation.error) : '');
  const hintText = !normalized
    ? pick(
        '留空保存将清除自定义标题并恢复运行时原始标题。',
        'Saving empty clears the custom title and restores the original runtime title.',
      )
    : session.customTitle
      ? pick(
          '当前已使用自定义标题，可随时一键恢复运行时原始标题。',
          'Custom title active. Reset anytime to restore the original runtime title.',
        )
      : pick('按 Enter 保存，按 Escape 取消。', 'Press Enter to save, or Escape to cancel.');
  const saveLabel = pending
    ? pick('保存中…', 'Saving…')
    : !normalized
      ? pick('恢复默认', 'Restore default')
      : pick('保存', 'Save');

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (overLimit) {
      setLocalError(
        pick(
          `会话标题不能超过 ${maxChars} 个字符。`,
          `Session title must be ${maxChars} characters or fewer.`,
        ),
      );
      return;
    }
    setLocalError('');
    renameMutation.mutate(normalized || null);
  }

  return (
    <div
      className="new-session-overlay"
      role="presentation"
      onClick={(e) => e.target === e.currentTarget && !pending && close()}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-rename-title"
        className="new-session rename-panel"
        data-testid="session-rename-dialog"
      >
        <header>
          <div className="share-panel-head">
            <h2 id="session-rename-title">{pick('重命名会话', 'Rename session')}</h2>
            <p className="share-panel-sub">
              {pick(
                '重命名后将在侧边栏、会话顶栏、CLI 与 MCP 中统一生效。',
                'Applies across sidebar, thread header, CLI, and MCP.',
              )}
            </p>
          </div>
          <button
            type="button"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={pending}
            onClick={close}
          >
            ×
          </button>
        </header>
        <form className="fork-form" onSubmit={handleSubmit}>
          <label>
            <span className="rename-field-head">
              <span>{pick('会话标题', 'Session title')}</span>
              <span
                className={'rename-counter' + (overLimit ? ' is-over' : '')}
                data-testid="session-rename-count"
              >
                {normalized.length} / {maxChars}
              </span>
            </span>
            <input
              ref={inputRef}
              type="text"
              value={title}
              disabled={pending}
              placeholder={pick(
                '输入自定义标题，留空恢复默认',
                'Enter a custom title, or leave empty to reset',
              )}
              aria-invalid={overLimit || Boolean(errorText)}
              data-testid="session-rename-input"
              onChange={(e) => {
                setTitle(e.target.value);
                if (localError) setLocalError('');
                if (renameMutation.error) renameMutation.reset();
              }}
            />
          </label>
          <p className="rename-hint">{hintText}</p>
          {errorText && (
            <p role="alert" className="problem" data-testid="session-rename-error">
              {errorText}
            </p>
          )}
          <div className="rename-actions">
            <button
              type="button"
              className="btn"
              disabled={pending || !session.customTitle}
              data-testid="session-rename-reset"
              onClick={() => {
                if (pending) return;
                setLocalError('');
                renameMutation.mutate(null);
              }}
            >
              <Icon name="restore" size={14} />
              <span>{pick('恢复默认标题', 'Reset to default')}</span>
            </button>
            <div className="rename-actions-right">
              <button
                type="button"
                className="btn"
                disabled={pending}
                data-testid="session-rename-cancel"
                onClick={close}
              >
                {pick('取消', 'Cancel')}
              </button>
              <button
                type="submit"
                className={'btn' + (!overLimit ? ' btn-primary' : '')}
                disabled={pending || overLimit}
                data-testid="session-rename-save"
              >
                <Icon name="pencil" size={14} />
                <span>{saveLabel}</span>
              </button>
            </div>
          </div>
        </form>
      </section>
    </div>
  );
}
