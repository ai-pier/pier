import { useCallback, useLayoutEffect, useRef, useState, type WheelEvent } from 'react';
import type { Detail } from '@ai-pier/core';
import { exchangeStartAt } from '@ai-pier/core/timeline';
import { createTranscriptAutoLoadGuard, nearTranscriptEnd } from '../transcript-viewport.ts';
import { useMessageJumpHighlight } from '../useSessionMessageJump.ts';
import { useTranscriptJump, type TranscriptJump } from '../useTranscriptJump.ts';
import { findMessageIndexCached } from './outline-index.ts';

export const TRANSCRIPT_PAGE_SIZE = 50;

export interface UseThreadWindowControllerParams {
  detail: Detail;
  jump?: TranscriptJump;
  earlier?: { load(): void; loading: boolean; error?: string };
  submissionCount: number;
  copyCount: number;
  visible?: boolean;
}

export function useThreadWindowController({
  detail,
  jump,
  earlier,
  submissionCount,
  copyCount,
  visible = true,
}: UseThreadWindowControllerParams) {
  const { messages, session } = detail;
  const [trackedSessionId, setTrackedSessionId] = useState(session.id);
  const [firstId, setFirstId] = useState<string | undefined>(
    () => messages[Math.max(0, messages.length - TRANSCRIPT_PAGE_SIZE)]?.id,
  );
  const [showLatest, setShowLatest] = useState(false);
  const [scrollable, setScrollable] = useState(false);
  const [following, setFollowing] = useState(true);
  const [pinnedJumpMessageId, setPinnedJumpMessageId] = useState<string | undefined>(undefined);

  if (trackedSessionId !== session.id) {
    setTrackedSessionId(session.id);
    setFirstId(messages[Math.max(0, messages.length - TRANSCRIPT_PAGE_SIZE)]?.id);
    setShowLatest(false);
    setScrollable(false);
    setFollowing(true);
    setPinnedJumpMessageId(undefined);
  }

  const start = exchangeStartAt(messages, findMessageIndexCached(messages, firstId));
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
  const handledJump = useRef<TranscriptJump>(undefined);
  const resetSessionIdRef = useRef<string | undefined>(undefined);
  const needsRestoreSyncRef = useRef(false);
  const { clearHighlight: clearJumpHighlight, flashHighlight } = useMessageJumpHighlight();

  useLayoutEffect(() => {
    const controller = guard.current!;
    if (resetSessionIdRef.current !== session.id) {
      resetSessionIdRef.current = session.id;
      needsRestoreSyncRef.current = false;
      controller.reset();
      prevStart.current = start;
      prevFirstMessageId.current = messages[0]?.id;
      prevMessageCount.current = messages.length;
      handledJump.current = undefined;
      clearJumpHighlight();
    } else {
      needsRestoreSyncRef.current = true;
    }
    return () => {
      clearJumpHighlight();
      controller.dispose();
    };
  }, [session.id, clearJumpHighlight]);

  const commitFrameIndicators = useCallback(
    (commit: {
      follow: boolean;
      scrollable: boolean;
      showLatest: boolean;
      shouldLoad: boolean;
    }) => {
      setFollowing((prev) => (prev === commit.follow ? prev : commit.follow));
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
    const isFollow = guard.current!.isFollowing();
    setFollowing((prev) => (prev === isFollow ? prev : isFollow));
    setScrollable((prev) => (prev === nextScrollable ? prev : nextScrollable));
    const el = viewport.current;
    const nextShowLatest = Boolean(el && nextScrollable && !isFollow && !nearTranscriptEnd(el));
    setShowLatest((prev) => (prev === nextShowLatest ? prev : nextShowLatest));
  }, []);

  useLayoutEffect(() => {
    if (!visible) return;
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

    const needsRestoreSync = needsRestoreSyncRef.current;
    if (needsRestoreSync) needsRestoreSyncRef.current = false;

    if (
      !controller.isInitialized() ||
      needsRestoreSync ||
      contentPrepended ||
      earlierLoading ||
      earlierError ||
      wasLoadingOrError
    ) {
      const nextScrollable = controller.syncLayout(viewport.current, layoutCtx);
      updateViewportIndicators(nextScrollable);
      return;
    }

    controller.scheduleFrameSync(
      getViewport,
      'layout',
      getScrollContext,
      commitFrameIndicators,
      layoutCtx,
    );
  }, [
    visible,
    session.id,
    messages,
    start,
    submissionCount,
    copyCount,
    detail.pendingOutputs,
    hasEarlier,
    earlierLoading,
    earlierError,
    updateViewportIndicators,
    getViewport,
    getScrollContext,
    commitFrameIndicators,
  ]);

  // Disconnect ResizeObserver completely when the thread pane/drawer is hidden or collapsed.
  useLayoutEffect(() => {
    if (!visible || !reading.current || !viewport.current) return;
    const observer = new ResizeObserver(() => {
      if (!viewport.current || viewport.current.clientHeight <= 0) return;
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
  }, [visible, session.id, getViewport, getScrollContext, commitFrameIndicators]);

  useTranscriptJump({
    jump,
    handledJump,
    messages,
    start,
    viewport,
    guard,
    setFirstId,
    setShowLatest,
    pinnedMessageId: pinnedJumpMessageId,
    setPinnedMessageId: setPinnedJumpMessageId,
    flashHighlight,
  });

  const triggerEarlier = useCallback(
    (manual: boolean) => {
      if (manual) {
        guard.current!.prepareManualLoad(viewport.current);
        setFollowing(false);
      }
      if (start > 0) {
        setFirstId(messages[Math.max(0, start - TRANSCRIPT_PAGE_SIZE)]?.id);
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
    if (!visible) return;
    guard.current!.scheduleFrameSync(
      getViewport,
      'scroll',
      getScrollContext,
      commitFrameIndicators,
    );
  }, [visible, getViewport, getScrollContext, commitFrameIndicators]);

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLDivElement>) => {
      if (!visible) return;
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
    },
    [visible],
  );

  const isFollowing = useCallback(() => guard.current!.isFollowing(), []);

  const handleWindowSettled = useCallback(() => {
    const el = viewport.current;
    if (!el || guard.current!.isFollowing()) return;
    guard.current!.markProgrammaticJump(el);
  }, []);

  const jumpToLatest = useCallback((behavior: 'auto' | 'smooth' = 'auto') => {
    setPinnedJumpMessageId(undefined);
    setFollowing(true);
    guard.current!.jumpToLatest(viewport.current, behavior);
    setShowLatest(false);
  }, []);

  return {
    start,
    hasEarlier,
    earlierLoading,
    earlierError,
    showLatest,
    scrollable,
    following,
    isFollowing,
    handleWindowSettled,
    pinnedJumpMessageId,
    viewport,
    reading,
    triggerEarlier,
    handleScroll,
    handleWheel,
    jumpToLatest,
  };
}
