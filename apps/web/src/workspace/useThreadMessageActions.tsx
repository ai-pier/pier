import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { Session } from '@ai-pier/core';
import { formatQuotedExcerpt, type MessageExcerpt } from '@ai-pier/react';
import { shouldAutoFocusInput } from '@ai-pier/react/shell';
import type { PierClient } from '@ai-pier/sdk';
import { appendComposerDraft, hasUnconfirmedComposerSend } from '../composer-draft.ts';
import { navigate } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { pierKeys } from '../pier-cache.ts';
import { ForwardMessageModal } from './ForwardMessageModal.tsx';

interface ForwardNotice {
  id: number;
  tone: 'info' | 'success';
  message: string;
  targetSessionId?: string;
}

const TOAST_TTL_MS = 6000;

export function useThreadMessageActions({
  sessionId,
  sourceSession,
  sessions,
  client,
  canReply,
  locale,
  isEn,
  pluginData,
}: {
  sessionId: string;
  sourceSession?: Session;
  sessions: readonly Session[];
  client: PierClient;
  canReply: boolean;
  locale: 'zh' | 'en';
  isEn: boolean;
  pluginData?: Record<string, unknown>;
}) {
  const cache = useQueryClient();
  const [forwardExcerpt, setForwardExcerpt] = useState<MessageExcerpt | null>(null);
  const [notice, setNotice] = useState<ForwardNotice | null>(null);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dismissNotice = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setNotice(null);
  }, []);

  const showNotice = useCallback(
    (tone: ForwardNotice['tone'], message: string, targetSessionId?: string) => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      const id = ++seqRef.current;
      setNotice({ id, tone, message, targetSessionId });
      timerRef.current = setTimeout(() => {
        setNotice((current) => (current?.id === id ? null : current));
        timerRef.current = null;
      }, TOAST_TTL_MS);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const onQuoteMessage = useCallback(
    (excerpt: MessageExcerpt) => {
      if (hasUnconfirmedComposerSend(sessionId)) {
        showNotice(
          'info',
          isEn
            ? 'This session has an unconfirmed send pending verification. Resolve it in the composer before quoting.'
            : '当前会话有待核对的发送，请先在输入框核对后再引用。',
        );
        return;
      }
      const quoted = formatQuotedExcerpt(excerpt, { isEn });
      if (!quoted) return;
      void appendComposerDraft(sessionId, {
        markdown: quoted,
        focus: shouldAutoFocusInput(),
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        showNotice('info', isEn ? `Quote failed: ${msg}` : `引用失败：${msg}`);
      });
    },
    [sessionId, isEn, showNotice],
  );

  const onForwardMessage = useCallback((excerpt: MessageExcerpt) => {
    setForwardExcerpt(excerpt);
  }, []);

  const handlePrefilledDraft = useCallback(
    (target: Session) => {
      setForwardExcerpt(null);
      navigate(target.id);
      const title = target.title || target.id;
      showNotice(
        'info',
        isEn
          ? `Inserted into draft in "${title}". Review and send when ready.`
          : `已填入「${title}」草稿，请确认后发送。`,
      );
    },
    [isEn, showNotice],
  );

  const handleSent = useCallback(
    (target: Session) => {
      setForwardExcerpt(null);
      void Promise.all([
        cache.invalidateQueries({ queryKey: pierKeys.session(target.id) }),
        cache.invalidateQueries({ queryKey: pierKeys.catalog }),
      ]);
      const title = target.title || target.id;
      showNotice(
        'success',
        isEn ? `Forwarded to "${title}".` : `已转发到「${title}」。`,
        target.id,
      );
    },
    [cache, isEn, showNotice],
  );

  const handleReviewTarget = useCallback((target: Session) => {
    setForwardExcerpt(null);
    navigate(target.id);
  }, []);

  const toastPortal =
    notice && typeof document !== 'undefined'
      ? createPortal(
          <div
            className={`fwd-toast is-${notice.tone}`}
            role="status"
            aria-live="polite"
            data-testid="forward-toast"
          >
            <span className="fwd-toast-text">{notice.message}</span>
            {notice.targetSessionId && (
              <button
                type="button"
                className="fwd-toast-action"
                data-testid="forward-toast-open"
                onClick={() => {
                  const targetId = notice.targetSessionId!;
                  dismissNotice();
                  navigate(targetId);
                }}
              >
                {isEn ? 'Open target session' : '查看目标会话'}
              </button>
            )}
            <button
              type="button"
              className="fwd-toast-close"
              aria-label={isEn ? 'Dismiss notice' : '关闭提示'}
              onClick={dismissNotice}
            >
              <Icon name="close" size={14} />
            </button>
          </div>,
          document.body,
        )
      : null;

  const overlay = (
    <>
      <ForwardMessageModal
        excerpt={forwardExcerpt}
        sourceSession={sourceSession}
        sessions={sessions}
        client={client}
        locale={locale}
        isEn={isEn}
        pluginData={pluginData}
        onClose={() => setForwardExcerpt(null)}
        onPrefilledDraft={handlePrefilledDraft}
        onSent={handleSent}
        onReviewTarget={handleReviewTarget}
      />
      {toastPortal}
    </>
  );

  return {
    onQuoteMessage: canReply ? onQuoteMessage : undefined,
    onForwardMessage: sessions.length > 0 ? onForwardMessage : undefined,
    overlay,
  };
}
