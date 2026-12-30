import { OutlineFab } from './OutlineFab.tsx';
import { useCallback, useLayoutEffect, useRef, useState, type WheelEvent } from 'react';
import type { Detail, ParsedSessionMention, SessionMention } from '@ai-pier/core';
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
import { exchangeStartAt } from '@ai-pier/core/timeline';
import type { PierClient } from '@ai-pier/sdk';
import { TranscriptHistoryBanner } from './TranscriptHistoryBanner.tsx';
import { TranscriptSubmissions } from './TranscriptSubmissions.tsx';
import { userPrompts } from './transcript-prompts.ts';
import { useTranscriptJump, type TranscriptJump } from './useTranscriptJump.ts';
import type { useSubmissionPreviews } from './useSessionSend.ts';
import { useMessageJumpHighlight } from './useSessionMessageJump.ts';
import { createTranscriptAutoLoadGuard, nearTranscriptEnd } from './transcript-viewport.ts';
import type { ThreadMessageFlowActions } from './workspace/useThreadMessageActions.tsx';

export { userPrompts };

const pageSize = 50;
setHighlightWorkerUrl(appBase() + 'assets/highlight-worker.js');
const transcriptRenderers: MessageRenderers = {
  work: ({ exchange, steps, preset }) => (exchange.live && !steps.length ? null : preset),
};

type Prompts = ReturnType<typeof userPrompts>;
type Jump = TranscriptJump;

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

  useTranscriptJump({
    jump,
    handledJump,
    messages,
    start,
    viewport,
    guard,
    setFirstId,
    setShowLatest,
    flashHighlight,
  });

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
            <TranscriptHistoryBanner
              loading={earlierLoading}
              error={earlierError}
              scrollable={scrollable}
              start={start}
              pageSize={pageSize}
              isEn={isEn}
              onTrigger={() => triggerEarlier(true)}
            />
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
