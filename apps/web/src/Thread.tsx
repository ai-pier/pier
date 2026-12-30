import { OutlineFab } from './OutlineFab.tsx';
import { useCallback, useLayoutEffect, useRef, useState, type WheelEvent } from 'react';
import {
  parsePromptEnvelopes,
  type Detail,
  type ParsedSessionMention,
  type SessionMention,
} from '@ai-pier/core';
import { appBase } from './environment.ts';
import { useLocale } from './i18n.tsx';
import {
  MessageFlow,
  setHighlightWorkerUrl,
  SubmissionPreview,
  type FileLinkRef,
  type PierToolBodyLoader,
  type MessageRenderers,
} from '@ai-pier/react';
import { exchangeStartAt, selectExchanges } from '@ai-pier/core/timeline';
import type { PierClient } from '@ai-pier/sdk';
import { TranscriptSubmissions } from './TranscriptSubmissions.tsx';
import type { useSubmissionPreviews } from './useSessionSend.ts';
import { useMessageJumpHighlight } from './useSessionMessageJump.ts';
import { createTranscriptAutoLoadGuard, nearTranscriptEnd } from './transcript-viewport.ts';
import type { ThreadMessageFlowActions } from './workspace/useThreadMessageActions.tsx';

export function userPrompts(
  messages: Detail['messages'],
  transform: (text: string) => import('@ai-pier/core/plugin').BubblePresentation = (text) => ({
    text,
  }),
) {
  return selectExchanges(messages).flatMap(({ prompt }) => {
    if (!prompt.length) return [];
    const raw = prompt
      .filter((m) => !m.presentation)
      .map((m) => m.text)
      .join(' ');
    const outer = transform(raw);
    const mentions = parsePromptEnvelopes(outer.text);
    const text =
      (mentions.text === outer.text ? mentions.text : transform(mentions.text).text).trim() ||
      outer.pills?.[0]?.label ||
      '';
    return [{ id: prompt[0].id, text: text.slice(0, 120) || '附件' }];
  });
}

const pageSize = 50;
setHighlightWorkerUrl(appBase() + 'assets/highlight-worker.js');
const transcriptRenderers: MessageRenderers = {
  work: ({ exchange, steps, preset }) => (exchange.live && !steps.length ? null : preset),
};

type Prompts = ReturnType<typeof userPrompts>;
interface Jump {
  messageId: string;
  nonce?: number;
  align?: 'start' | 'center';
}

export interface InitialSubmissionPreview {
  requestId: string;
  text: string;
  at: string;
  mentions?: readonly SessionMention[];
}

export function Transcript({
  prompts,
  onJump,
  detail,
  client,
  jump,
  earlier,
  toolBodyLoader,
  submissionView,
  initialSubmission,
  canInterrupt = false,
  onOpenMention,
  onOpenFile,
  messageActions,
}: {
  prompts: Prompts;
  detail: Detail;
  client: PierClient;
  jump?: Jump;
  onJump(id: string): void;
  earlier?: { load(): void; loading: boolean; error?: string };
  toolBodyLoader?: PierToolBodyLoader;
  submissionView: ReturnType<typeof useSubmissionPreviews>;
  initialSubmission?: InitialSubmissionPreview;
  canInterrupt?: boolean;
  onOpenMention?(mention: ParsedSessionMention): void;
  onOpenFile?(ref: FileLinkRef): void;
  messageActions?: ThreadMessageFlowActions;
}) {
  const { locale, isEn } = useLocale();
  const { messages, session } = detail;
  const { pending: submissions, copies, imagePreviews } = submissionView;
  const [trackedSessionId, setTrackedSessionId] = useState(session.id);
  const [firstId, setFirstId] = useState<string | undefined>(
    () => messages[Math.max(0, messages.length - pageSize)]?.id,
  );
  const [showLatest, setShowLatest] = useState(false);
  const [scrollable, setScrollable] = useState(false);

  if (trackedSessionId !== session.id) {
    setTrackedSessionId(session.id);
    setFirstId(messages[Math.max(0, messages.length - pageSize)]?.id);
    setShowLatest(false);
    setScrollable(false);
  }

  const start = exchangeStartAt(
    messages,
    messages.findIndex((message) => message.id === firstId),
  );
  const hasEarlier = start > 0 || !!earlier;
  const earlierLoading = start === 0 && Boolean(earlier?.loading);
  const earlierError = start === 0 ? earlier?.error : undefined;

  const viewport = useRef<HTMLDivElement>(null);
  const reading = useRef<HTMLDivElement>(null);
  const guard = useRef<ReturnType<typeof createTranscriptAutoLoadGuard>>(undefined);
  guard.current ??= createTranscriptAutoLoadGuard();
  const prevStart = useRef(start);
  const prevFirstMessageId = useRef<string | undefined>(messages[0]?.id);
  const prevMessageCount = useRef(messages.length);
  const prevEarlierLoading = useRef(earlierLoading);
  const prevEarlierError = useRef(Boolean(earlierError));
  const handledJump = useRef<Jump>(undefined);
  const { clearHighlight: clearJumpHighlight, flashHighlight } = useMessageJumpHighlight();

  useLayoutEffect(() => {
    const controller = guard.current!;
    controller.reset();
    prevStart.current = start;
    prevFirstMessageId.current = messages[0]?.id;
    prevMessageCount.current = messages.length;
    handledJump.current = undefined;
    clearJumpHighlight();
    return () => {
      clearJumpHighlight();
      controller.dispose();
    };
  }, [session.id, clearJumpHighlight]);

  const commitFrameIndicators = useCallback(
    (commit: { scrollable: boolean; showLatest: boolean; shouldLoad: boolean }) => {
      setScrollable((prev) => (prev === commit.scrollable ? prev : commit.scrollable));
      setShowLatest((prev) => (prev === commit.showLatest ? prev : commit.showLatest));
      if (commit.shouldLoad) scrollStateRef.current.triggerEarlier(false);
    },
    [],
  );

  const getViewport = useCallback(() => viewport.current, []);

  const getScrollContext = useCallback(() => {
    const state = scrollStateRef.current;
    return {
      hasEarlier: state.hasEarlier,
      loading: state.earlierLoading,
      hasError: state.hasError,
      hasMessages: state.hasMessages,
    };
  }, []);

  const updateViewportIndicators = useCallback((nextScrollable: boolean) => {
    setScrollable((prev) => (prev === nextScrollable ? prev : nextScrollable));
    const el = viewport.current;
    const nextShowLatest = Boolean(
      el && nextScrollable && !guard.current!.isFollowing() && !nearTranscriptEnd(el),
    );
    setShowLatest((prev) => (prev === nextShowLatest ? prev : nextShowLatest));
  }, []);

  useLayoutEffect(() => {
    const firstMessageId = messages[0]?.id;
    const contentPrepended =
      start < prevStart.current ||
      (prevFirstMessageId.current !== undefined &&
        firstMessageId !== undefined &&
        firstMessageId !== prevFirstMessageId.current &&
        messages.length > prevMessageCount.current);
    const wasLoadingOrError = prevEarlierLoading.current || prevEarlierError.current;
    prevStart.current = start;
    prevFirstMessageId.current = firstMessageId;
    prevMessageCount.current = messages.length;
    prevEarlierLoading.current = earlierLoading;
    prevEarlierError.current = Boolean(earlierError);

    const controller = guard.current!;
    const layoutCtx = {
      loading: earlierLoading,
      hasError: Boolean(earlierError),
      hasMessages: messages.length > 0,
      contentPrepended,
    };

    // Keep pre-paint synchronous anchoring for initial positioning, history prepend,
    // and loading/error enter or exit transitions so there is zero flash and <= 2px anchor drift.
    if (
      !controller.isInitialized() ||
      contentPrepended ||
      earlierLoading ||
      earlierError ||
      wasLoadingOrError
    ) {
      const nextScrollable = controller.syncLayout(viewport.current, layoutCtx);
      updateViewportIndicators(nextScrollable);
      return;
    }

    // Coalesce ordinary streaming message commits into the single per-frame rAF pass.
    controller.scheduleFrameSync(
      getViewport,
      'layout',
      getScrollContext,
      commitFrameIndicators,
      layoutCtx,
    );
  }, [
    session.id,
    messages,
    start,
    submissions.length,
    copies.length,
    detail.pendingOutputs,
    hasEarlier,
    earlierLoading,
    earlierError,
    updateViewportIndicators,
    getViewport,
    getScrollContext,
    commitFrameIndicators,
  ]);

  useLayoutEffect(() => {
    if (!reading.current || !viewport.current) return;
    const observer = new ResizeObserver(() => {
      guard.current!.scheduleFrameSync(
        getViewport,
        'resize',
        getScrollContext,
        commitFrameIndicators,
      );
    });
    observer.observe(reading.current);
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [session.id, getViewport, getScrollContext, commitFrameIndicators]);

  useLayoutEffect(() => {
    if (!jump || jump === handledJump.current) return;
    const index = messages.findIndex((m) => m.id === jump.messageId);
    if (index < 0) return;
    const exchangeStart = exchangeStartAt(messages, index);
    if (index < start) {
      setFirstId(messages[exchangeStart].id);
      return;
    }
    const fallbackId = messages[exchangeStart]?.id;
    const target =
      viewport.current?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(jump.messageId)}"]`,
      ) ??
      (fallbackId && fallbackId !== jump.messageId
        ? viewport.current?.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(fallbackId)}"]`,
          )
        : null);
    if (target && viewport.current) {
      handledJump.current = jump;
      target.scrollIntoView({ block: jump.align ?? 'start' });
      guard.current!.markProgrammaticJump(viewport.current);
      setShowLatest(!guard.current!.isFollowing() && !nearTranscriptEnd(viewport.current));
      flashHighlight(target);
    }
  }, [jump, start, messages, flashHighlight]);

  const triggerEarlier = useCallback(
    (manual: boolean) => {
      if (manual) {
        guard.current!.prepareManualLoad(viewport.current);
      }
      if (start > 0) {
        setFirstId(messages[Math.max(0, start - pageSize)].id);
        return;
      }
      if (earlier && !earlier.loading) {
        setFirstId(undefined);
        earlier.load();
      }
    },
    [earlier, messages, start],
  );

  const scrollStateRef = useRef({
    hasEarlier,
    earlierLoading,
    hasError: Boolean(earlierError),
    hasMessages: messages.length > 0,
    triggerEarlier,
  });
  scrollStateRef.current = {
    hasEarlier,
    earlierLoading,
    hasError: Boolean(earlierError),
    hasMessages: messages.length > 0,
    triggerEarlier,
  };

  const handleScroll = useCallback(() => {
    guard.current!.scheduleFrameSync(
      getViewport,
      'scroll',
      getScrollContext,
      commitFrameIndicators,
    );
  }, [getViewport, getScrollContext, commitFrameIndicators]);

  const handleWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const state = scrollStateRef.current;
    if (
      guard.current!.handleWheel(el, event.deltaY, {
        hasEarlier: state.hasEarlier,
        loading: state.earlierLoading,
        hasError: state.hasError,
        hasMessages: state.hasMessages,
      })
    ) {
      state.triggerEarlier(false);
    }
  }, []);

  return (
    <div className="transcript-shell pier-content-fade-in">
      <div
        ref={viewport}
        className="transcript"
        data-testid="transcript"
        aria-label={isEn ? 'Conversation transcript' : '对话记录'}
        onScroll={handleScroll}
        onWheel={handleWheel}
      >
        <div ref={reading} className="reading">
          {hasEarlier && (
            <div
              className="transcript-history"
              data-testid="transcript-history"
              data-state={
                earlierLoading ? 'loading' : earlierError ? 'error' : scrollable ? 'auto' : 'manual'
              }
            >
              {earlierLoading ? (
                <div className="transcript-history-status" role="status" aria-live="polite">
                  <span className="transcript-history-spinner" aria-hidden="true" />
                  <span>{isEn ? 'Loading earlier messages…' : '正在读取更早的消息…'}</span>
                </div>
              ) : earlierError ? (
                <div className="transcript-history-error" role="alert">
                  <span className="transcript-history-error-text">{earlierError}</span>
                  <button
                    type="button"
                    className="transcript-history-retry"
                    data-testid="transcript-history-retry"
                    onClick={() => triggerEarlier(true)}
                  >
                    {isEn ? 'Retry' : '重试'}
                  </button>
                </div>
              ) : !scrollable ? (
                <button
                  type="button"
                  className="transcript-history-btn is-fallback"
                  data-testid="transcript-history-trigger"
                  onClick={() => triggerEarlier(true)}
                >
                  {start > 0
                    ? isEn
                      ? `Load ${Math.min(pageSize, start)} earlier messages`
                      : `查看更早的 ${Math.min(pageSize, start)} 条`
                    : isEn
                      ? 'Load earlier messages'
                      : '查看更早的消息'}
                </button>
              ) : (
                <button
                  type="button"
                  className="transcript-history-btn is-subtle"
                  data-testid="transcript-history-trigger"
                  onClick={() => triggerEarlier(true)}
                >
                  {isEn ? 'Scroll up for earlier messages' : '向上滚动加载更早消息'}
                </button>
              )}
            </div>
          )}
          {!messages.length && !detail.pendingOutputs?.length && !initialSubmission && (
            <p className="empty">这段会话还没有可展示的消息。</p>
          )}
          <MessageFlow
            sessionId={session.id}
            client={client}
            renderers={transcriptRenderers}
            imagePreviews={imagePreviews}
            toolBodyLoader={toolBodyLoader}
            htmlRuntimeAssets={appBase() + 'assets/pier-html/'}
            turns={detail.turns}
            pendingOutputs={detail.pendingOutputs}
            hideClock={session.activity.state === 'running'}
            messages={messages}
            start={start}
            agent={session.agent}
            active={session.activity?.state === 'running'}
            isEn={isEn}
            onOpenMention={onOpenMention}
            onOpenFile={onOpenFile}
            {...messageActions}
          />
          {initialSubmission && !messages.some((m) => m.role === 'user') && (
            <SubmissionPreview
              key={initialSubmission.requestId}
              requestId={initialSubmission.requestId}
              text={initialSubmission.text}
              at={initialSubmission.at}
              accepted
              locale={locale}
              mentions={initialSubmission.mentions?.map((m) => ({
                sessionId: m.sessionId,
                title: m.title || m.sessionId,
                agent: m.agent,
                deviceName: m.deviceName,
                cwd: m.cwd,
              }))}
              onOpenMention={onOpenMention}
            />
          )}
          <TranscriptSubmissions
            sessionId={session.id}
            detail={detail}
            client={client}
            canInterrupt={canInterrupt}
            submissionView={submissionView}
            onOpenMention={onOpenMention}
          />
        </div>
      </div>
      {showLatest && <OutlineFab prompts={prompts} onJump={onJump} />}
      {showLatest && (
        <button
          className="jump-latest"
          type="button"
          onClick={() => {
            guard.current!.jumpToLatest(viewport.current);
            setShowLatest(false);
          }}
        >
          ↓ {isEn ? 'Jump to latest' : '回到最新'}
        </button>
      )}
    </div>
  );
}

export { ThreadHeader } from './ThreadHeader.tsx';
