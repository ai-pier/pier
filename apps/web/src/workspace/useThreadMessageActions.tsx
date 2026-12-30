import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { Message, Session } from '@ai-pier/core';
import type { MessageActionItem, MessageSelectionKind } from '@ai-pier/core/plugin';
import {
  copyExcerptText,
  formatMergedCopyText,
  formatMergedQuotedExcerpts,
  messageExcerptKey,
  sortExcerptsByTimeline,
  type MessageActionsResolver,
  type MessageExcerpt,
} from '@ai-pier/react';
import { shouldAutoFocusInput } from '@ai-pier/react/shell';
import type { PierClient } from '@ai-pier/sdk';
import { appendComposerDraft, hasUnconfirmedComposerSend } from '../composer-draft.ts';
import { navigate } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { pierKeys } from '../pier-cache.ts';
import { useMessageActionPlugins } from '../plugin-host.ts';
import { ForwardMessageModal } from './ForwardMessageModal.tsx';
import { MultiSelectActionBar } from './MultiSelectActionBar.tsx';

interface ForwardNotice {
  id: number;
  tone: 'info' | 'success' | 'error';
  message: string;
  targetSessionId?: string;
}

export interface ThreadMessageFlowActions {
  onQuoteMessage?: (excerpt: MessageExcerpt) => void;
  onForwardMessage?: (excerpt: MessageExcerpt) => void;
  multiSelectActive: boolean;
  selectedMessageKeys: ReadonlySet<string>;
  onEnterMultiSelect: (excerpt: MessageExcerpt) => void;
  onToggleMultiSelect: (excerpt: MessageExcerpt) => void;
  resolveMessageActions?: MessageActionsResolver;
}

const TOAST_TTL_MS = 6000;
const EMPTY_EXCERPTS: readonly MessageExcerpt[] = [];
const EMPTY_MESSAGES: readonly Message[] = [];
const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

export function useThreadMessageActions({
  sessionId,
  sourceSession,
  messages = EMPTY_MESSAGES,
  sessions,
  client,
  canReply,
  locale,
  isEn,
  pluginData,
}: {
  sessionId: string;
  sourceSession?: Session;
  messages?: readonly Message[];
  sessions: readonly Session[];
  client: PierClient;
  canReply: boolean;
  locale: 'zh' | 'en';
  isEn: boolean;
  pluginData?: Record<string, unknown>;
}) {
  const cache = useQueryClient();
  const pluginActionsHost = useMessageActionPlugins();
  const [forwardExcerpts, setForwardExcerpts] = useState<readonly MessageExcerpt[]>(EMPTY_EXCERPTS);
  const [multiSelectActive, setMultiSelectActive] = useState(false);
  const [selectedByKey, setSelectedByKey] = useState<ReadonlyMap<string, MessageExcerpt>>(
    () => new Map(),
  );
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const [notice, setNotice] = useState<ForwardNotice | null>(null);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  const exitMultiSelect = useCallback(() => {
    setMultiSelectActive(false);
    setSelectedByKey(new Map());
    setCopyState('idle');
  }, []);

  useEffect(() => {
    exitMultiSelect();
    setForwardExcerpts(EMPTY_EXCERPTS);
  }, [sessionId, exitMultiSelect]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!multiSelectActive || forwardExcerpts.length > 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        exitMultiSelect();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [multiSelectActive, forwardExcerpts.length, exitMultiSelect]);

  const selectedMessageKeys = useMemo<ReadonlySet<string>>(
    () => (selectedByKey.size === 0 ? EMPTY_KEY_SET : new Set(selectedByKey.keys())),
    [selectedByKey],
  );

  const selectedExcerpts = useMemo(
    () => sortExcerptsByTimeline([...selectedByKey.values()], messages),
    [selectedByKey, messages],
  );

  const quoteExcerpts = useCallback(
    (excerpts: readonly MessageExcerpt[]): boolean => {
      if (!excerpts.length) return false;
      if (hasUnconfirmedComposerSend(sessionId)) {
        showNotice(
          'info',
          isEn
            ? 'This session has an unconfirmed send pending verification. Resolve it in the composer before quoting.'
            : '当前会话有待核对的发送，请先在输入框核对后再引用。',
        );
        return false;
      }
      const quoted = formatMergedQuotedExcerpts(excerpts, { isEn });
      if (!quoted) return false;
      void appendComposerDraft(sessionId, {
        markdown: quoted,
        focus: shouldAutoFocusInput(),
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        showNotice('error', isEn ? `Quote failed: ${msg}` : `引用失败：${msg}`);
      });
      return true;
    },
    [sessionId, isEn, showNotice],
  );

  const onQuoteMessage = useCallback(
    (excerpt: MessageExcerpt) => {
      quoteExcerpts([excerpt]);
    },
    [quoteExcerpts],
  );

  const onForwardMessage = useCallback((excerpt: MessageExcerpt) => {
    setForwardExcerpts([excerpt]);
  }, []);

  const onEnterMultiSelect = useCallback((initialExcerpt: MessageExcerpt) => {
    const key = messageExcerptKey(initialExcerpt);
    setMultiSelectActive(true);
    setSelectedByKey(new Map([[key, initialExcerpt]]));
    setCopyState('idle');
  }, []);

  const onToggleMultiSelect = useCallback((excerpt: MessageExcerpt) => {
    const key = messageExcerptKey(excerpt);
    setSelectedByKey((prev) => {
      const next = new Map(prev);
      if (next.has(key)) next.delete(key);
      else next.set(key, excerpt);
      return next;
    });
  }, []);

  const sourceSessionRef = useRef(sourceSession);
  sourceSessionRef.current = sourceSession;
  const hasSourceSession = Boolean(sourceSession);
  const hasSessions = sessions.length > 0;

  const resolveMessageActions = useCallback<MessageActionsResolver>(
    (excerpts, selectionKind: MessageSelectionKind, close) => {
      const currentSource = sourceSessionRef.current;
      if (!currentSource || !excerpts.length || !pluginActionsHost) return [];
      let rawItems: MessageActionItem[];
      try {
        rawItems = pluginActionsHost.messageActions({
          session: currentSource,
          excerpts,
          selectionKind,
          isEn,
          close,
        });
      } catch (err) {
        console.error('Message action provider failed', err);
        return [];
      }
      if (!rawItems.length) return [];
      return rawItems.map((item) => ({
        ...item,
        onSelect: async () => {
          try {
            await item.onSelect();
          } catch (err) {
            console.error('Message plugin action failed', item.id, err);
            const msg = err instanceof Error && err.message ? err.message : String(err);
            showNotice(
              'error',
              isEn ? `Action "${item.label}" failed: ${msg}` : `操作「${item.label}」失败：${msg}`,
            );
          }
        },
      }));
    },
    [pluginActionsHost, isEn, showNotice],
  );

  const handleCopyMulti = useCallback(async () => {
    if (!selectedExcerpts.length) return;
    const text = formatMergedCopyText(selectedExcerpts, { isEn });
    const result = await copyExcerptText(text);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    setCopyState(result.ok ? 'copied' : 'error');
    if (!result.ok) {
      showNotice('error', isEn ? `Copy failed: ${result.error}` : `复制失败：${result.error}`);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopyState('idle');
      copyTimerRef.current = null;
    }, 1800);
  }, [selectedExcerpts, isEn, showNotice]);

  const handleQuoteMulti = useCallback(() => {
    if (!selectedExcerpts.length) return;
    if (quoteExcerpts(selectedExcerpts)) {
      exitMultiSelect();
    }
  }, [selectedExcerpts, quoteExcerpts, exitMultiSelect]);

  const handleForwardMulti = useCallback(() => {
    if (!selectedExcerpts.length) return;
    setForwardExcerpts(selectedExcerpts);
  }, [selectedExcerpts]);

  const handlePrefilledDraft = useCallback(
    (target: Session) => {
      setForwardExcerpts(EMPTY_EXCERPTS);
      exitMultiSelect();
      navigate(target.id);
      const title = target.title || target.id;
      showNotice(
        'info',
        isEn
          ? `Inserted into draft in "${title}". Review and send when ready.`
          : `已填入「${title}」草稿，请确认后发送。`,
      );
    },
    [exitMultiSelect, isEn, showNotice],
  );

  const handleSent = useCallback(
    (target: Session) => {
      setForwardExcerpts(EMPTY_EXCERPTS);
      exitMultiSelect();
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
    [cache, exitMultiSelect, isEn, showNotice],
  );

  const handleReviewTarget = useCallback((target: Session) => {
    setForwardExcerpts(EMPTY_EXCERPTS);
    navigate(target.id);
  }, []);

  const multiPluginActions = useMemo(
    () =>
      multiSelectActive && selectedExcerpts.length > 0
        ? resolveMessageActions(selectedExcerpts, 'multi', exitMultiSelect)
        : [],
    [multiSelectActive, selectedExcerpts, resolveMessageActions, exitMultiSelect],
  );

  const flowProps = useMemo<ThreadMessageFlowActions>(
    () => ({
      onQuoteMessage: canReply ? onQuoteMessage : undefined,
      onForwardMessage: hasSessions ? onForwardMessage : undefined,
      multiSelectActive,
      selectedMessageKeys,
      onEnterMultiSelect,
      onToggleMultiSelect,
      resolveMessageActions:
        hasSourceSession && pluginActionsHost ? resolveMessageActions : undefined,
    }),
    [
      canReply,
      onQuoteMessage,
      hasSessions,
      onForwardMessage,
      multiSelectActive,
      selectedMessageKeys,
      onEnterMultiSelect,
      onToggleMultiSelect,
      hasSourceSession,
      pluginActionsHost,
      resolveMessageActions,
    ],
  );

  const bottomBar = multiSelectActive ? (
    <MultiSelectActionBar
      selectedCount={selectedExcerpts.length}
      isEn={isEn}
      canQuote={canReply}
      canForward={sessions.length > 0}
      copyState={copyState}
      pluginActions={multiPluginActions}
      onCopy={() => void handleCopyMulti()}
      onQuote={handleQuoteMulti}
      onForward={handleForwardMulti}
      onCancel={exitMultiSelect}
    />
  ) : null;

  const toastPortal =
    notice && typeof document !== 'undefined'
      ? createPortal(
          <div
            className={`fwd-toast is-${notice.tone}`}
            role={notice.tone === 'error' ? 'alert' : 'status'}
            aria-live={notice.tone === 'error' ? 'assertive' : 'polite'}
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
        excerpts={forwardExcerpts}
        sourceSession={sourceSession}
        sessions={sessions}
        client={client}
        locale={locale}
        isEn={isEn}
        pluginData={pluginData}
        onClose={() => setForwardExcerpts(EMPTY_EXCERPTS)}
        onPrefilledDraft={handlePrefilledDraft}
        onSent={handleSent}
        onReviewTarget={handleReviewTarget}
      />
      {toastPortal}
    </>
  );

  return {
    multiSelectActive,
    flowProps,
    bottomBar,
    overlay,
  };
}
