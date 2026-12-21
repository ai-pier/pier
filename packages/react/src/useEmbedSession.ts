import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Approval, Detail, LiveConversation, Session, TranscriptPage } from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { advanceTranscript, prependTranscript } from '@ai-pier/core/timeline';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { authErrorStatus } from './primitives/shared.ts';
import type { PierSessionEmbedProps, PierSessionEmbedClient } from './SessionEmbed.tsx';
import { createEmbedAutoLoadGuard } from './embed-viewport.ts';
export function useEmbedSession({
  client: givenClient,
  token: propToken,
  fetch: customFetch,
  eventStream,
  hubOrigin,
  sessionId,
  recentTurns = 10,
  enableMentions = false,
  locale = 'zh',
  onTokenExpired,
  onDetailChange,
  onError,
}: PierSessionEmbedProps) {
  const isEn = locale === 'en';
  const [overrideToken, setOverrideToken] = useState<string | undefined>(undefined);
  const activeToken = overrideToken ?? propToken;
  const refreshingToken = useRef<{ token: string | undefined; promise: Promise<boolean> } | null>(
    null,
  );
  const refreshedFromToken = useRef<string | undefined>(undefined);

  useEffect(() => {
    setOverrideToken(undefined);
    refreshedFromToken.current = undefined;
  }, [propToken, sessionId]);

  const client = useMemo<PierSessionEmbedClient>(
    () =>
      givenClient ??
      new PierClient({
        baseUrl: hubOrigin ?? '',
        token: activeToken,
        fetch: customFetch,
      }),
    [givenClient, hubOrigin, activeToken, customFetch],
  );

  const [detail, setDetail] = useState<Detail | null>(null);
  const [historyPage, setHistoryPage] = useState<TranscriptPage | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [scrollable, setScrollable] = useState(false);
  const [live, setLive] = useState<LiveConversation | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const bodyRef = useRef<HTMLDivElement>(null);
  const readingRef = useRef<HTMLDivElement>(null);
  const scrollGuardRef = useRef<ReturnType<typeof createEmbedAutoLoadGuard> | undefined>(undefined);
  scrollGuardRef.current ??= createEmbedAutoLoadGuard();
  const historyPageRef = useRef<TranscriptPage | null>(null);
  const historyPendingRef = useRef<{ sessionId: string; before: string } | null>(null);
  const detailSessionRef = useRef<string | null>(null);
  // Strict single-flight per session epoch. SSE bursts must coalesce into one
  // in-flight read plus at most one trailing refresh; otherwise slow reads are
  // permanently superseded by newer request sequences and the loading flag can
  // never clear (the self-amplifying request storm / stuck spinner).
  const sessionEpochRef = useRef(0);
  const inFlightReadRef = useRef(false);
  const pendingSilentReloadRef = useRef(false);
  const pendingExplicitReloadRef = useRef(false);
  const mountedRef = useRef(true);
  const loadDetailRef = useRef<(silent?: boolean) => Promise<void>>(async () => {});
  const prevFirstMessageIdRef = useRef<string | undefined>(undefined);
  const prevMessageCountRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  // Hosts commonly pass fresh inline closures on every render. Holding the
  // callback in a ref keeps handleAuthError/loadDetail/SSE effects stable so
  // unrelated parent re-renders do not reset detail and reconnect the stream.
  const onTokenExpiredRef = useRef(onTokenExpired);
  onTokenExpiredRef.current = onTokenExpired;
  // Keep the latest detail callback without subscribing the load effects to its
  // identity: hosts often pass inline closures, and re-running loadDetail would
  // issue a duplicate read. The effect below depends only on `detail`.
  const onDetailChangeRef = useRef(onDetailChange);
  onDetailChangeRef.current = onDetailChange;

  const [workspaceSessions, setWorkspaceSessions] = useState<Session[]>([]);
  const [mentionsLoading, setMentionsLoading] = useState(false);
  const handleAuthError = useCallback(
    async (cause: unknown): Promise<boolean> => {
      const status = authErrorStatus(cause);
      const tokenExpired = onTokenExpiredRef.current;
      if ((status !== 401 && status !== 403) || !tokenExpired) {
        return false;
      }
      if (refreshedFromToken.current !== undefined && refreshedFromToken.current === activeToken) {
        return true;
      }
      if (refreshingToken.current && refreshingToken.current.token === activeToken) {
        return refreshingToken.current.promise;
      }
      const pending = (async () => {
        try {
          const nextToken = await tokenExpired();
          if (typeof nextToken === 'string' && nextToken.trim() && nextToken !== activeToken) {
            refreshedFromToken.current = activeToken;
            setOverrideToken(nextToken.trim());
            return true;
          }
          return false;
        } finally {
          if (refreshingToken.current?.token === activeToken) {
            refreshingToken.current = null;
          }
        }
      })();
      refreshingToken.current = { token: activeToken, promise: pending };
      return pending;
    },
    [activeToken],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadDetail = useCallback(
    async (silent = false) => {
      const epoch = sessionEpochRef.current;
      // One read per session epoch at a time. A silent SSE refresh only marks a
      // single trailing pass; it never increments a sequence, starts a competing
      // request, or invalidates the in-flight response.
      if (inFlightReadRef.current) {
        if (silent) {
          pendingSilentReloadRef.current = true;
        } else {
          pendingExplicitReloadRef.current = true;
          setLoading(true);
        }
        return;
      }
      inFlightReadRef.current = true;
      if (!silent) setLoading(true);
      setError('');
      let authHandled = false;
      try {
        const next = await client.read(sessionId, { recentTurns, toolBodies: 'on-demand' });
        if (sessionEpochRef.current !== epoch || !mountedRef.current) return;
        const sameSession =
          detailSessionRef.current === next.session.id && historyPageRef.current !== null;
        const nextPage = sameSession ? advanceTranscript(historyPageRef.current!, next) : next;
        const sameBoundary =
          sameSession && nextPage.history?.before === historyPageRef.current?.history?.before;
        detailSessionRef.current = next.session.id;
        historyPageRef.current = nextPage;
        if (!sameBoundary) {
          historyPendingRef.current = null;
          setLoadingEarlier(false);
          setHistoryError('');
        }
        setDetail(next);
        setHistoryPage(nextPage);
        if (next.session.activity.state === 'waiting-approval' && next.canReview) {
          const list = await client.approvals(sessionId).catch(() => []);
          if (sessionEpochRef.current !== epoch || !mountedRef.current) return;
          setApprovals(list);
        } else {
          setApprovals([]);
        }
      } catch (cause) {
        if (sessionEpochRef.current !== epoch || !mountedRef.current) return;
        if (await handleAuthError(cause)) {
          authHandled = true;
          return;
        }
        const err =
          cause instanceof Error
            ? cause
            : new Error(isEn ? 'Failed to load session' : '读取会话失败');
        setError(err.message);
        onErrorRef.current?.(err);
      } finally {
        // A session/client switch already bumped the epoch and owns the new
        // flight; this stale read must not touch its flags or loading state.
        if (sessionEpochRef.current !== epoch || !mountedRef.current) return;
        inFlightReadRef.current = false;
        if (!silent) setLoading(false);
        if (authHandled) return;
        if (pendingSilentReloadRef.current) {
          pendingSilentReloadRef.current = false;
          void loadDetailRef.current(true);
        } else if (pendingExplicitReloadRef.current) {
          pendingExplicitReloadRef.current = false;
          void loadDetailRef.current(false);
        }
      }
    },
    [client, sessionId, recentTurns, handleAuthError, isEn],
  );
  loadDetailRef.current = loadDetail;

  const loadEarlier = useCallback(
    async (manual: boolean) => {
      const readHistory = client.readHistory?.bind(client);
      const currentPage = historyPageRef.current;
      const before = currentPage?.history?.before;
      if (!readHistory || !currentPage || !before || historyPendingRef.current) return;
      if (detailSessionRef.current !== sessionId) return;
      if (manual) {
        scrollGuardRef.current!.prepareManualLoad(bodyRef.current);
      }
      const request = { sessionId, before };
      historyPendingRef.current = request;
      setLoadingEarlier(true);
      setHistoryError('');
      try {
        const older = await readHistory(sessionId, {
          before,
          turns: recentTurns,
          toolBodies: 'on-demand',
        });
        if (historyPendingRef.current !== request) return;
        if (older.sessionId !== sessionId) {
          throw new Error(isEn ? 'History belongs to another session.' : '历史记录来自其他会话。');
        }
        const latestPage = historyPageRef.current;
        if (!latestPage) return;
        const merged = prependTranscript(latestPage, before, older);
        historyPageRef.current = merged;
        historyPendingRef.current = null;
        setHistoryPage(merged);
        setLoadingEarlier(false);
      } catch (cause) {
        if (historyPendingRef.current !== request) return;
        historyPendingRef.current = null;
        setLoadingEarlier(false);
        if (await handleAuthError(cause)) return;
        const err =
          cause instanceof Error
            ? cause
            : new Error(isEn ? 'Failed to load earlier messages' : '读取更早消息失败');
        setHistoryError(err.message);
        onErrorRef.current?.(err);
      }
    },
    [client, sessionId, recentTurns, handleAuthError, isEn],
  );

  const loadWorkspaceSessions = useCallback(async () => {
    if (!enableMentions) return;
    const fetcher = client.sessions ?? client.list;
    if (!fetcher) return;
    setMentionsLoading(true);
    try {
      const res = await fetcher.call(client);
      const list = Array.isArray(res) ? res : res.sessions;
      setWorkspaceSessions(list);
    } catch {
      // Scoped session grants cannot list workspace sessions; degrade silently.
    } finally {
      setMentionsLoading(false);
    }
  }, [client, enableMentions]);

  useLayoutEffect(() => {
    const guard = scrollGuardRef.current!;
    guard.reset();
    prevFirstMessageIdRef.current = undefined;
    prevMessageCountRef.current = 0;
    setScrollable(false);
    return () => guard.dispose();
  }, [sessionId]);

  useEffect(() => {
    // Invalidate any in-flight read from the previous session/client epoch and
    // start the new single-flight owner from a clean coalescing state.
    sessionEpochRef.current += 1;
    inFlightReadRef.current = false;
    pendingSilentReloadRef.current = false;
    pendingExplicitReloadRef.current = false;
    scrollGuardRef.current!.reset();
    historyPageRef.current = null;
    historyPendingRef.current = null;
    detailSessionRef.current = null;
    prevFirstMessageIdRef.current = undefined;
    prevMessageCountRef.current = 0;
    setDetail(null);
    setHistoryPage(null);
    setLoadingEarlier(false);
    setHistoryError('');
    setScrollable(false);
    setLive(null);
    setApprovals([]);
    void loadDetail(false);
  }, [loadDetail]);

  useEffect(() => {
    onDetailChangeRef.current?.(detail);
  }, [detail]);

  useEffect(() => {
    if (!enableMentions) return;
    void loadWorkspaceSessions();
  }, [enableMentions, loadWorkspaceSessions]);

  useEffect(() => {
    let detailTimer: ReturnType<typeof setTimeout> | undefined;
    let liveTimer: ReturnType<typeof setTimeout> | undefined;
    const handleEvent = (event: { sessionId: string; type: string }) => {
      if (event.sessionId !== sessionId) return;
      if (
        event.type === 'message.delta' ||
        event.type === 'message.started' ||
        event.type === 'message.completed'
      ) {
        if (liveTimer) clearTimeout(liveTimer);
        liveTimer = setTimeout(() => {
          void client
            .readLive(sessionId)
            .then((snapshot) => setLive(snapshot))
            .catch(() => {});
        }, 80);
        return;
      }
      if (detailTimer) clearTimeout(detailTimer);
      detailTimer = setTimeout(() => {
        void loadDetail(true);
      }, 180);
    };
    const handleStreamError = (_message: string, closed: boolean, status?: number) => {
      if (closed && (status === 401 || status === 403)) {
        void handleAuthError(
          new PierClientError(
            'unauthorized',
            isEn ? 'Authorization expired' : '授权已失效',
            status,
          ),
        );
      }
    };
    const stop = eventStream
      ? eventStream.subscribe(handleEvent, {
          sessionId,
          onCatalog: enableMentions ? () => void loadWorkspaceSessions() : undefined,
          onError: handleStreamError,
        })
      : client.subscribe(handleEvent, {
          session: sessionId,
          onCatalog: enableMentions ? () => void loadWorkspaceSessions() : undefined,
          onError: handleStreamError,
          onTokenExpired: onTokenExpiredRef.current
            ? async () => {
                const nextToken = await onTokenExpiredRef.current?.();
                if (typeof nextToken === 'string' && nextToken.trim()) {
                  refreshedFromToken.current = activeToken;
                  setOverrideToken(nextToken.trim());
                  return nextToken.trim();
                }
                return undefined;
              }
            : undefined,
        });
    return () => {
      if (detailTimer) clearTimeout(detailTimer);
      if (liveTimer) clearTimeout(liveTimer);
      stop();
    };
  }, [
    client,
    eventStream,
    sessionId,
    loadDetail,
    handleAuthError,
    enableMentions,
    loadWorkspaceSessions,
    isEn,
  ]);

  const projected = useMemo(() => {
    if (!detail) return null;
    const source = historyPage
      ? {
          ...detail,
          messages: historyPage.messages,
          turns: historyPage.turns,
        }
      : detail;
    return applyLiveConversation(source, live ?? undefined);
  }, [detail, historyPage, live]);
  const projectedMessages = projected?.messages ?? [];
  const projectedTurns = projected?.turns ?? detail?.turns;
  const hasEarlier = Boolean(client.readHistory && historyPage?.history?.before);
  const hasMessagesRef = useRef(projectedMessages.length > 0);
  hasMessagesRef.current = projectedMessages.length > 0;

  useLayoutEffect(() => {
    const firstId = projectedMessages[0]?.id;
    const contentPrepended =
      prevFirstMessageIdRef.current !== undefined &&
      firstId !== undefined &&
      firstId !== prevFirstMessageIdRef.current &&
      projectedMessages.length > prevMessageCountRef.current;
    prevFirstMessageIdRef.current = firstId;
    prevMessageCountRef.current = projectedMessages.length;

    const nextScrollable = scrollGuardRef.current!.syncLayout(bodyRef.current, {
      loading: loadingEarlier,
      hasError: Boolean(historyError),
      hasMessages: projectedMessages.length > 0,
      contentPrepended,
    });
    setScrollable((prev) => (prev === nextScrollable ? prev : nextScrollable));
  }, [sessionId, projectedMessages, hasEarlier, loadingEarlier, historyError]);

  const hasDetail = Boolean(detail);
  useLayoutEffect(() => {
    if (!hasDetail || !bodyRef.current || !readingRef.current) return;
    const observer = new ResizeObserver(() => {
      const nextScrollable = scrollGuardRef.current!.syncResize(
        bodyRef.current,
        hasMessagesRef.current,
      );
      setScrollable((prev) => (prev === nextScrollable ? prev : nextScrollable));
    });
    observer.observe(bodyRef.current);
    observer.observe(readingRef.current);
    return () => observer.disconnect();
  }, [sessionId, hasDetail]);

  const questionClient = useMemo(
    () =>
      client.answerQuestion ? { answerQuestion: client.answerQuestion.bind(client) } : undefined,
    [client],
  );
  const handleQuestionAnswered = useCallback(() => {
    void loadDetail(true);
  }, [loadDetail]);
  const handleQuestionError = useCallback(
    (err: Error) => {
      void handleAuthError(err);
      onErrorRef.current?.(err);
    },
    [handleAuthError],
  );

  return {
    isEn,
    client,
    detail,
    loadingEarlier,
    historyError,
    scrollable,
    setScrollable,
    approvals,
    loading,
    error,
    setError,
    bodyRef,
    readingRef,
    scrollGuardRef,
    workspaceSessions,
    mentionsLoading,
    handleAuthError,
    loadDetail,
    loadEarlier,
    loadWorkspaceSessions,
    projectedMessages,
    projectedTurns,
    hasEarlier,
    questionClient,
    handleQuestionAnswered,
    handleQuestionError,
  };
}
