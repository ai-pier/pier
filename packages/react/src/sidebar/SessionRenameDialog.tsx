import { useLayoutEffect, useId, useRef, useState, type FormEvent } from 'react';
import { sessionTitleLimits, type Session } from '@ai-pier/core';
import { Icon } from './Icon.tsx';
import { focusInputIfDesktop } from '../primitives/focus-guard.ts';
import { formatError, type PierLocale, type PierTheme } from '../primitives/shared.ts';

const normalizeDraft = (value: string) =>
  value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export interface SessionRenameDialogProps {
  session: Session;
  locale: PierLocale;
  theme?: PierTheme;
  rename(id: string, title: string | null): Promise<void>;
  close(): void;
}

export function SessionRenameDialog({
  session,
  locale,
  theme,
  rename,
  close,
}: SessionRenameDialogProps) {
  const isEn = locale === 'en';
  const pick = (zh: string, en: string) => (isEn ? en : zh);
  const id = useId();
  const [title, setTitle] = useState(session.title);
  const [localError, setLocalError] = useState('');
  const [pending, setPending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    focusInputIfDesktop(inputRef.current, { select: true });
    return () => el.close();
  }, []);

  async function save(next: string | null) {
    if (pending) return;
    setLocalError('');
    setPending(true);
    try {
      await rename(session.id, next);
      close();
    } catch (error) {
      setLocalError(formatError(error, pick('重命名失败', 'Rename failed')));
      setPending(false);
    }
  }

  const normalized = normalizeDraft(title);
  const maxChars = sessionTitleLimits.maxChars;
  const overLimit = normalized.length > maxChars;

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
    void save(normalized || null);
  }

  return (
    <dialog
      ref={dialog}
      data-pier-sidebar=""
      data-pier-ui=""
      data-pier-theme={theme}
      aria-labelledby={id}
      className="pier-rename-dialog"
      data-testid="session-rename-dialog"
      onCancel={(e) => {
        e.preventDefault();
        if (!pending) close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !pending) close();
      }}
    >
      <section className="pier-dialog-card">
        <header>
          <div>
            <h2 id={id}>{pick('重命名会话', 'Rename session')}</h2>
            <p className="rename-hint">
              {pick(
                '重命名后将在侧边栏、会话顶栏、CLI 与 MCP 中统一生效。',
                'Applies across sidebar, thread header, CLI, and MCP.',
              )}
            </p>
          </div>
          <button
            type="button"
            className="pier-icon-btn"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={pending}
            onClick={close}
          >
            ×
          </button>
        </header>
        <form onSubmit={handleSubmit}>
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
              className="pier-input"
              type="text"
              value={title}
              disabled={pending}
              placeholder={pick(
                '输入自定义标题，留空恢复默认',
                'Enter a custom title, or leave empty to reset',
              )}
              aria-invalid={overLimit || Boolean(localError)}
              data-testid="session-rename-input"
              onChange={(e) => {
                setTitle(e.target.value);
                if (localError) setLocalError('');
              }}
            />
          </label>
          <p className="rename-hint">{hintText}</p>
          {localError && (
            <p role="alert" className="problem" data-testid="session-rename-error">
              {localError}
            </p>
          )}
          <div className="rename-actions">
            <button
              type="button"
              className="pier-btn"
              disabled={pending || !session.customTitle}
              data-testid="session-rename-reset"
              onClick={() => {
                if (pending) return;
                setLocalError('');
                void save(null);
              }}
            >
              <Icon name="restore" size={14} />
              <span>{pick('恢复默认标题', 'Reset to default')}</span>
            </button>
            <div className="rename-actions-right">
              <button
                type="button"
                className="pier-btn"
                disabled={pending}
                data-testid="session-rename-cancel"
                onClick={close}
              >
                {pick('取消', 'Cancel')}
              </button>
              <button
                type="submit"
                className="pier-btn is-primary"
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
    </dialog>
  );
}
