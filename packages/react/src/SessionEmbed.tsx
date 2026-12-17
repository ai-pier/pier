import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  Approval,
  Decision,
  Detail,
  LiveConversation,
  ParsedSessionMention,
  PermissionMode,
  Receipt,
  ReplyModels,
  ReplySettings,
  Session,
  SessionList,
  SessionMention,
  TranscriptPage,
  TurnDelivery,
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { advanceTranscript, prependTranscript } from '@ai-pier/core/timeline';
import { PierClient, PierClientError, type SharedEventStream } from '@ai-pier/sdk';
import { MessageFlow, type MessageRenderers } from './MessageFlow.tsx';
import type { FileLinkRef } from './flow/file-link.ts';
import { RunningBar } from './RunningBar.tsx';
import { PlanDock } from './PlanDock.tsx';
import {
  ACCEPT_COMPOSER_IMAGES,
  addMentionItem,
  compactReplySettings,
  findActiveMentionQuery,
  insertMentionIntoText,
  rankMentionCandidates,
  readComposerImages,
  resolveTurnDelivery,
  toReplyImages,
  type ActiveMentionRange,
  type ComposerImageItem,
} from './composer/headless.ts';
import {
  ComposerImageStrip,
  ComposerMentionChips,
  ComposerMentionPopover,
  ComposerReplyControlsDrawer,
  ComposerReplyControlsTrigger,
} from './composer/ComposerControls.tsx';
import { PierQuestionCard } from './primitives/QuestionCard.tsx';
import { authErrorStatus, makeUuid, type PierLocale, type PierTheme } from './primitives/shared.ts';

export type PierSessionEmbedClient = Pick<
  PierClient,
  | 'read'
  | 'readLive'
  | 'readToolBody'
  | 'approvals'
  | 'decide'
  | 'interrupt'
  | 'send'
  | 'subscribe'
  | 'image'
  | 'html'
> &
  Partial<
    Pick<
      PierClient,
      | 'readHistory'
      | 'list'
      | 'replyModels'
      | 'sessionPermissionModes'
      | 'permissionModes'
      | 'answerQuestion'
    >
  > & {
    /** Optional structural alias for `list()` used by custom client wrappers. */
    sessions?: (options?: { signal?: AbortSignal }) => Promise<SessionList | Session[]>;
  };

export interface PierSessionEmbedProps {
  /** Pre-configured PierClient (or compatible structural client; takes precedence over `hubOrigin` / `token`). */
  client?: PierSessionEmbedClient;
  /** Optional shared SSE stream from `createSharedEventStream(client)` to avoid extra connections. */
  eventStream?: SharedEventStream;
  /** Hub base URL (e.g. `https://hub.example.com`). */
  hubOrigin?: string;
  /** Capability grant token, share token, or user Bearer token (omit when using SSO cookies). */
  token?: string;
  /** Optional custom fetch implementation (e.g. passing `{ credentials: 'include' }`). */
  fetch?: typeof fetch;
  /** Target session ID to display and subscribe to. */
  sessionId: string;
  /** Interaction mode: `'auto'` follows server `detail.access.mode`; `'read-only'` hides reply controls. */
  mode?: 'auto' | 'read-only' | 'reply';
  /** Number of recent turns to request initially (default 10). */
  recentTurns?: number;
  /** Deployed HTML preview runtime assets URL for `<HtmlPreview />`. */
  htmlRuntimeAssets?: string;
  /** Optional custom MessageFlow renderers. */
  renderers?: MessageRenderers;
  /** Render compact header with title, status pill, and refresh action (default true). */
  showHeader?: boolean;
  /** Progressive enhancement: enable `@` workspace session mention autocomplete (default false). */
  enableMentions?: boolean;
  /** Progressive enhancement: enable file picker / paste / drag-and-drop image attachments (default false). */
  enableImages?: boolean;
  /** Progressive enhancement: enable model / reasoning effort / guarded permission controls (default false). */
  enableReplyControls?: boolean;
  /** Progressive enhancement: enable in-flight turn delivery controls (`steer` / `queue`) and queued preview bar (default false). */
  enableDeliveryControls?: boolean;
  /** Progressive enhancement: render interactive native question cards for `detail.pendingQuestions` (default false). */
  enableQuestions?: boolean;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Optional explicit theme override (`'light'` or `'dark'`); omits to inherit host theme. */
  theme?: PierTheme;
  /** Called on HTTP 401/403 so the host can issue a fresh token; returning a new token retries automatically. */
  onTokenExpired?: () => void | Promise<string | undefined>;
  /** Fired after a reply is acknowledged by the origin device. */
  onSent?: (receipt: Receipt) => void;
  /** Invoked when the user clicks an inline or trailing @session mention chip. */
  onOpenMention?: (mention: ParsedSessionMention) => void;
  /** Invoked when the user clicks a `file://` inline artifact chip. */
  onOpenFile?: (ref: FileLinkRef) => void;
  /** Fired on read/send/SSE errors. */
  onError?: (error: Error) => void;
  className?: string;
}

const EMBED_AUTO_LOAD_THRESHOLD_PX = 240;
const EMBED_NEAR_END_PX = 32;
const EMBED_SCROLLABLE_MIN_OVERFLOW_PX = 48;
const EMBED_WHEEL_EDGE_COOLDOWN_MS = 400;

interface EmbedTranscriptAnchor {
  element?: HTMLElement;
  id?: string;
  offset: number;
  scrollHeight: number;
  scrollTop: number;
}

function embedNearEnd(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < EMBED_NEAR_END_PX;
}

function embedIsScrollable(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.clientHeight > EMBED_SCROLLABLE_MIN_OVERFLOW_PX;
}

function embedVisibleAnchor(viewport: HTMLElement): EmbedTranscriptAnchor | undefined {
  const edge = viewport.getBoundingClientRect().top;
  let anchor: { element: HTMLElement; id: string; offset: number } | undefined;
  for (const element of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = element.getBoundingClientRect();
    if (!rect.height || rect.bottom <= edge) continue;
    const current = { element, id: element.dataset.messageId!, offset: rect.top - edge };
    if (rect.top > edge) {
      const picked = anchor ?? current;
      return {
        ...picked,
        scrollHeight: viewport.scrollHeight,
        scrollTop: viewport.scrollTop,
      };
    }
    anchor = current;
  }
  if (anchor) {
    return {
      ...anchor,
      scrollHeight: viewport.scrollHeight,
      scrollTop: viewport.scrollTop,
    };
  }
  if (viewport.scrollHeight > 0) {
    return {
      offset: 0,
      scrollHeight: viewport.scrollHeight,
      scrollTop: viewport.scrollTop,
    };
  }
  return undefined;
}

function embedRestorePosition(
  viewport: HTMLElement,
  follow: boolean,
  anchor: EmbedTranscriptAnchor | undefined,
): boolean {
  const before = viewport.scrollTop;
  if (follow) {
    const target = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    if (Math.abs(target - before) >= 0.5) {
      viewport.scrollTop = viewport.scrollHeight;
      return viewport.scrollTop !== before;
    }
    return false;
  }
  if (!anchor) return false;
  let current: HTMLElement | null = null;
  if (anchor.element && viewport.contains(anchor.element)) {
    current = anchor.element;
  } else if (anchor.id) {
    current = viewport.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.id)}"]`);
  }
  if (current) {
    const top = current.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    const delta = top - anchor.offset;
    if (Math.abs(delta) >= 0.5) {
      viewport.scrollTop = before + delta;
      return viewport.scrollTop !== before;
    }
    return false;
  }
  const heightDelta = viewport.scrollHeight - anchor.scrollHeight;
  if (Math.abs(heightDelta) >= 0.5) {
    viewport.scrollTop = Math.max(0, anchor.scrollTop + heightDelta);
    return viewport.scrollTop !== before;
  }
  return false;
}

function createEmbedAutoLoadGuard() {
  let follow = true;
  let anchor: EmbedTranscriptAnchor | undefined;
  let initialPositioned = false;
  let lastScrollTop: number | undefined;
  let awaitingStart = false;
  let settling = false;
  let prevLoading = false;
  let prevHasError = false;
  let errorPaused = false;
  let lastSettledAt = 0;
  let settleRaf = 0;
  let awaitingRaf1 = 0;
  let awaitingRaf2 = 0;

  function cancelFrames() {
    if (settleRaf) {
      cancelAnimationFrame(settleRaf);
      settleRaf = 0;
    }
    if (awaitingRaf1) {
      cancelAnimationFrame(awaitingRaf1);
      awaitingRaf1 = 0;
    }
    if (awaitingRaf2) {
      cancelAnimationFrame(awaitingRaf2);
      awaitingRaf2 = 0;
    }
  }

  function clearAwaitingStart() {
    awaitingStart = false;
    if (awaitingRaf1) {
      cancelAnimationFrame(awaitingRaf1);
      awaitingRaf1 = 0;
    }
    if (awaitingRaf2) {
      cancelAnimationFrame(awaitingRaf2);
      awaitingRaf2 = 0;
    }
  }

  function armAwaitingStart() {
    clearAwaitingStart();
    awaitingStart = true;
    awaitingRaf1 = requestAnimationFrame(() => {
      awaitingRaf1 = 0;
      awaitingRaf2 = requestAnimationFrame(() => {
        awaitingRaf2 = 0;
        awaitingStart = false;
      });
    });
  }

  function scheduleSettle(viewport: HTMLElement | null) {
    if (settleRaf) cancelAnimationFrame(settleRaf);
    settling = true;
    settleRaf = requestAnimationFrame(() => {
      settleRaf = 0;
      settling = false;
      lastSettledAt = performance.now();
      if (viewport) {
        lastScrollTop = viewport.scrollTop;
      }
    });
  }

  function reset() {
    cancelFrames();
    follow = true;
    anchor = undefined;
    initialPositioned = false;
    lastScrollTop = undefined;
    awaitingStart = false;
    settling = false;
    prevLoading = false;
    prevHasError = false;
    errorPaused = false;
    lastSettledAt = 0;
  }

  function syncLayout(
    viewport: HTMLElement | null,
    ctx: { loading: boolean; hasError: boolean; hasMessages: boolean; contentPrepended?: boolean },
  ): boolean {
    if (ctx.loading) {
      clearAwaitingStart();
      errorPaused = false;
    } else if (prevLoading && !ctx.loading) {
      clearAwaitingStart();
      if (ctx.hasError) errorPaused = true;
      scheduleSettle(viewport);
    } else if (!prevHasError && ctx.hasError) {
      clearAwaitingStart();
      errorPaused = true;
    } else if (!ctx.hasError) {
      errorPaused = false;
    }
    prevLoading = ctx.loading;
    prevHasError = ctx.hasError;

    if (ctx.contentPrepended) {
      clearAwaitingStart();
      scheduleSettle(viewport);
    }

    if (!viewport) return false;
    const moved = embedRestorePosition(viewport, follow, anchor);
    if (moved || follow || lastScrollTop === undefined) {
      lastScrollTop = viewport.scrollTop;
    }
    if (!initialPositioned && ctx.hasMessages && viewport.clientHeight > 0) {
      initialPositioned = true;
      lastScrollTop = viewport.scrollTop;
    }
    return embedIsScrollable(viewport);
  }

  function syncResize(viewport: HTMLElement | null, hasMessages: boolean): boolean {
    if (!viewport) return false;
    const moved = embedRestorePosition(viewport, follow, anchor);
    if (moved || follow || lastScrollTop === undefined) {
      lastScrollTop = viewport.scrollTop;
    }
    if (!initialPositioned && hasMessages && viewport.clientHeight > 0) {
      initialPositioned = true;
      lastScrollTop = viewport.scrollTop;
    }
    return embedIsScrollable(viewport);
  }

  function handleScroll(
    viewport: HTMLElement,
    ctx: { hasEarlier: boolean; loading: boolean; hasError: boolean; hasMessages: boolean },
  ): { scrollable: boolean; shouldLoad: boolean } {
    const currentTop = viewport.scrollTop;
    const prevTop = lastScrollTop;
    lastScrollTop = currentTop;

    const scrollable = embedIsScrollable(viewport);
    const atEnd = embedNearEnd(viewport);
    const movedUp = prevTop !== undefined && currentTop < prevTop - 0.5;
    if (atEnd) {
      follow = true;
    } else if (movedUp) {
      follow = false;
    }
    anchor = follow ? undefined : embedVisibleAnchor(viewport);

    if (errorPaused && currentTop > EMBED_AUTO_LOAD_THRESHOLD_PX) {
      errorPaused = false;
    }

    const shouldLoad =
      initialPositioned &&
      ctx.hasMessages &&
      ctx.hasEarlier &&
      !ctx.loading &&
      !awaitingStart &&
      !settling &&
      !errorPaused &&
      !follow &&
      scrollable &&
      movedUp &&
      currentTop <= EMBED_AUTO_LOAD_THRESHOLD_PX;

    if (shouldLoad) {
      anchor = embedVisibleAnchor(viewport);
      follow = false;
      armAwaitingStart();
    }

    return { scrollable, shouldLoad };
  }

  function handleWheel(
    viewport: HTMLElement,
    deltaY: number,
    ctx: { hasEarlier: boolean; loading: boolean; hasError: boolean; hasMessages: boolean },
  ): boolean {
    if (deltaY >= 0 || viewport.scrollTop > 2) return false;
    if (
      !initialPositioned ||
      !ctx.hasMessages ||
      !ctx.hasEarlier ||
      ctx.loading ||
      awaitingStart ||
      settling ||
      errorPaused
    ) {
      return false;
    }
    if (performance.now() - lastSettledAt < EMBED_WHEEL_EDGE_COOLDOWN_MS) return false;
    anchor = embedVisibleAnchor(viewport);
    follow = false;
    lastScrollTop = viewport.scrollTop;
    armAwaitingStart();
    return true;
  }

  function prepareManualLoad(viewport: HTMLElement | null) {
    errorPaused = false;
    follow = false;
    anchor = viewport ? embedVisibleAnchor(viewport) : undefined;
    if (viewport) {
      lastScrollTop = viewport.scrollTop;
    }
    armAwaitingStart();
  }

  return {
    reset,
    dispose: cancelFrames,
    syncLayout,
    syncResize,
    handleScroll,
    handleWheel,
    prepareManualLoad,
  };
}

function activityLabel(state: string | undefined, locale: PierLocale): string {
  const isEn = locale === 'en';
  switch (state) {
    case 'running':
      return isEn ? 'Running' : '运行中';
    case 'waiting-approval':
      return isEn ? 'Approval needed' : '待审批';
    case 'waiting-input':
      return isEn ? 'Waiting input' : '待输入';
    case 'failed':
      return isEn ? 'Failed' : '执行失败';
    case 'interrupted':
      return isEn ? 'Interrupted' : '已中断';
    case 'idle':
      return isEn ? 'Idle' : '空闲';
    default:
      return isEn ? 'Connected' : '已连接';
  }
}

export function PierSessionEmbed({
  client: givenClient,
  eventStream,
  hubOrigin,
  token: propToken,
  fetch: customFetch,
  sessionId,
  mode = 'auto',
  recentTurns = 10,
  htmlRuntimeAssets,
  renderers,
  showHeader = true,
  enableMentions = false,
  enableImages = false,
  enableReplyControls = false,
  enableDeliveryControls = false,
  enableQuestions = false,
  locale = 'zh',
  theme,
  onTokenExpired,
  onSent,
  onOpenMention,
  onOpenFile,
  onError,
  className,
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
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [decidingKey, setDecidingKey] = useState('');

  const bodyRef = useRef<HTMLDivElement>(null);
  const readingRef = useRef<HTMLDivElement>(null);
  const scrollGuardRef = useRef<ReturnType<typeof createEmbedAutoLoadGuard> | undefined>(undefined);
  scrollGuardRef.current ??= createEmbedAutoLoadGuard();
  const historyPageRef = useRef<TranscriptPage | null>(null);
  const historyPendingRef = useRef<{ sessionId: string; before: string } | null>(null);
  const detailSessionRef = useRef<string | null>(null);
  const activeLoadSeqRef = useRef(0);
  const prevFirstMessageIdRef = useRef<string | undefined>(undefined);
  const prevMessageCountRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // Progressive composer state (only active when the corresponding flag is true).
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [workspaceSessions, setWorkspaceSessions] = useState<Session[]>([]);
  const [mentionsLoading, setMentionsLoading] = useState(false);
  const [mentions, setMentions] = useState<SessionMention[]>([]);
  const [mentionRange, setMentionRange] = useState<ActiveMentionRange | null>(null);
  const [mentionManualOpen, setMentionManualOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);

  const [images, setImages] = useState<ComposerImageItem[]>([]);
  const [draggingFiles, setDraggingFiles] = useState(false);

  const [replyCatalog, setReplyCatalog] = useState<ReplyModels | undefined>(undefined);
  const [permissionModes, setPermissionModes] = useState<PermissionMode[]>([]);
  const [controlsLoading, setControlsLoading] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [replySettings, setReplySettings] = useState<ReplySettings>({});
  const [deliveryMode, setDeliveryMode] = useState<TurnDelivery['mode']>('steer');

  useEffect(() => {
    setMentions([]);
    setMentionRange(null);
    setMentionManualOpen(false);
    setMentionIndex(0);
    setImages([]);
    setDraggingFiles(false);
    setControlsOpen(false);
    setReplySettings({});
    setReplyCatalog(undefined);
    setPermissionModes([]);
    setDeliveryMode('steer');
  }, [sessionId]);

  const handleAuthError = useCallback(
    async (cause: unknown): Promise<boolean> => {
      const status = authErrorStatus(cause);
      if ((status !== 401 && status !== 403) || !onTokenExpired) {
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
          const nextToken = await onTokenExpired();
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
    [onTokenExpired, activeToken],
  );

  const loadDetail = useCallback(
    async (silent = false) => {
      const reqSeq = ++activeLoadSeqRef.current;
      if (!silent) setLoading(true);
      setError('');
      try {
        const next = await client.read(sessionId, { recentTurns, toolBodies: 'on-demand' });
        if (activeLoadSeqRef.current !== reqSeq) return;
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
          if (activeLoadSeqRef.current !== reqSeq) return;
          setApprovals(list);
        } else {
          setApprovals([]);
        }
      } catch (cause) {
        if (activeLoadSeqRef.current !== reqSeq) return;
        if (await handleAuthError(cause)) return;
        const err =
          cause instanceof Error
            ? cause
            : new Error(isEn ? 'Failed to load session' : '读取会话失败');
        setError(err.message);
        onErrorRef.current?.(err);
      } finally {
        if (!silent && activeLoadSeqRef.current === reqSeq) setLoading(false);
      }
    },
    [client, sessionId, recentTurns, handleAuthError, isEn],
  );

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
    if (!enableMentions) return;
    void loadWorkspaceSessions();
  }, [enableMentions, loadWorkspaceSessions]);

  const detailAgent = detail?.session.agent;
  const detailDeviceId = detail?.session.device?.id;
  const detailCanConfigure = detail?.canConfigureReply;

  useEffect(() => {
    if (!enableReplyControls || !detailAgent) return;
    const controller = new AbortController();
    setControlsLoading(true);
    const modelsPromise =
      detailCanConfigure === true && client.replyModels
        ? client.replyModels(sessionId, { signal: controller.signal }).catch(() => undefined)
        : Promise.resolve(undefined);
    const permsPromise = client.sessionPermissionModes
      ? client.sessionPermissionModes(sessionId, { signal: controller.signal }).catch(() =>
          client.permissionModes
            ? client
                .permissionModes(detailAgent, {
                  deviceId: detailDeviceId,
                  signal: controller.signal,
                })
                .catch(() => [])
            : [],
        )
      : client.permissionModes
        ? client
            .permissionModes(detailAgent, {
              deviceId: detailDeviceId,
              signal: controller.signal,
            })
            .catch(() => [])
        : Promise.resolve([]);

    void Promise.all([modelsPromise, permsPromise])
      .then(([catalog, perms]) => {
        if (controller.signal.aborted) return;
        setReplyCatalog(catalog);
        setPermissionModes(perms ?? []);
      })
      .finally(() => {
        if (!controller.signal.aborted) setControlsLoading(false);
      });

    return () => controller.abort();
  }, [enableReplyControls, client, sessionId, detailAgent, detailDeviceId, detailCanConfigure]);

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

  const canReply = mode !== 'read-only' && detail?.access.mode === 'reply';
  const isRunning = detail?.session.activity.state === 'running';
  const canSteer = Boolean(
    enableDeliveryControls && mode !== 'read-only' && detail?.steerableTurnId,
  );
  const canQueue = Boolean(
    enableDeliveryControls && mode !== 'read-only' && detail?.queueableTurnId,
  );
  const activeDelivery = useMemo(
    () =>
      enableDeliveryControls && mode !== 'read-only' && detail
        ? resolveTurnDelivery(detail, deliveryMode)
        : undefined,
    [enableDeliveryControls, mode, detail, deliveryMode],
  );
  const queuedMessages = enableDeliveryControls ? (detail?.queuedMessages ?? []) : [];
  const pendingQuestions =
    enableQuestions && mode !== 'read-only' ? (detail?.pendingQuestions ?? []) : [];
  const canCompose = canReply || Boolean(activeDelivery);
  const canAttachImages = enableImages && detail?.acceptsImages !== false;
  const hasEnhancedComposer =
    enableMentions || enableImages || enableReplyControls || Boolean(activeDelivery);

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

  const selectedMentionIds = useMemo(() => new Set(mentions.map((m) => m.sessionId)), [mentions]);
  const mentionPopoverOpen = enableMentions && (!!mentionRange || mentionManualOpen);
  const mentionQuery = mentionRange?.query ?? '';
  const mentionCandidates = useMemo(
    () =>
      mentionPopoverOpen
        ? rankMentionCandidates(workspaceSessions, {
            query: mentionQuery,
            excludeSessionId: sessionId,
            currentTitle: detail?.session.title,
            currentCwd: detail?.session.cwd,
            currentDeviceId: detail?.session.device?.id,
            selectedIds: selectedMentionIds,
          })
        : [],
    [
      mentionPopoverOpen,
      workspaceSessions,
      mentionQuery,
      sessionId,
      detail?.session.title,
      detail?.session.cwd,
      detail?.session.device?.id,
      selectedMentionIds,
    ],
  );

  const pickMention = useCallback(
    (target: Session) => {
      const caret = textareaRef.current?.selectionStart ?? draft.length;
      const { nextText, nextCaret } = insertMentionIntoText(
        draft,
        mentionRange,
        caret,
        target.title || target.id,
        locale,
      );
      setDraft(nextText);
      setMentions((prev) => addMentionItem(prev, target, locale));
      setMentionRange(null);
      setMentionManualOpen(false);
      setMentionIndex(0);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [draft, mentionRange, locale],
  );

  const attachFiles = useCallback(
    async (files: File[]) => {
      if (!canAttachImages || !files.length || sending) return;
      setError('');
      try {
        const added = await readComposerImages(images, files, locale);
        setImages((prev) => [...prev, ...added]);
      } catch (cause) {
        const err =
          cause instanceof Error
            ? cause
            : new Error(isEn ? 'Failed to attach image' : '添加图片失败');
        setError(err.message);
        onError?.(err);
      }
    },
    [canAttachImages, sending, images, locale, isEn, onError],
  );

  const canSendPayload = Boolean(
    draft.trim() || (enableImages && images.length > 0) || (enableMentions && mentions.length > 0),
  );

  const handleSend = async () => {
    const text = draft.trim();
    if (!canSendPayload || sending || !canCompose) return;
    setSending(true);
    setError('');
    setMentionRange(null);
    setMentionManualOpen(false);
    try {
      const sendOptions: {
        images?: ReturnType<typeof toReplyImages>;
        mentions?: SessionMention[];
        settings?: ReplySettings;
        delivery?: TurnDelivery;
      } = {};
      if (enableImages && images.length > 0) {
        sendOptions.images = toReplyImages(images);
      }
      if (enableMentions && mentions.length > 0) {
        sendOptions.mentions = mentions;
      }
      if (activeDelivery) {
        sendOptions.delivery = activeDelivery;
      } else if (enableReplyControls) {
        const compact = compactReplySettings(replySettings);
        if (compact) sendOptions.settings = compact;
      }
      const hasOptions = Object.keys(sendOptions).length > 0;
      const receipt = hasOptions
        ? await client.send(sessionId, text, makeUuid(), sendOptions)
        : await client.send(sessionId, text, makeUuid());
      setDraft('');
      setImages([]);
      setMentions([]);
      onSent?.(receipt);
      void loadDetail(true);
    } catch (cause) {
      if (await handleAuthError(cause)) return;
      const err =
        cause instanceof Error ? cause : new Error(isEn ? 'Failed to send reply' : '发送消息失败');
      setError(err.message);
      onError?.(err);
    } finally {
      setSending(false);
    }
  };

  const handleInterrupt = async () => {
    if (!detail?.interruptibleTurnId || interrupting) return;
    setInterrupting(true);
    setError('');
    try {
      await client.interrupt(sessionId, detail.interruptibleTurnId, makeUuid());
      void loadDetail(true);
    } catch (cause) {
      const err =
        cause instanceof Error ? cause : new Error(isEn ? 'Failed to stop turn' : '中断执行失败');
      setError(err.message);
      onError?.(err);
    } finally {
      setInterrupting(false);
    }
  };

  const handleDecision = async (key: string, decision: Decision) => {
    if (decidingKey) return;
    setDecidingKey(key);
    setError('');
    try {
      await client.decide(sessionId, key, decision, makeUuid());
      void loadDetail(true);
    } catch (cause) {
      const err =
        cause instanceof Error
          ? cause
          : new Error(isEn ? 'Failed to submit approval decision' : '提交审批决定失败');
      setError(err.message);
      onError?.(err);
    } finally {
      setDecidingKey('');
    }
  };

  const composerPlaceholder = activeDelivery
    ? activeDelivery.mode === 'queue'
      ? isEn
        ? 'Queue a message for the next turn (Cmd/Ctrl + Enter)…'
        : '排入队列，当前轮次结束后发送（Cmd/Ctrl + Enter）…'
      : isEn
        ? 'Steer the active turn with extra guidance (Cmd/Ctrl + Enter)…'
        : '给当前轮次补充引导（Cmd/Ctrl + Enter）…'
    : enableMentions
      ? isEn
        ? 'Write a reply… Type @ to mention a session (Cmd/Ctrl + Enter to send)'
        : '输入追问内容，输入 @ 可引用会话（Cmd/Ctrl + Enter 发送）…'
      : isEn
        ? 'Write a reply (Cmd/Ctrl + Enter to send)…'
        : '输入追问内容（Cmd/Ctrl + Enter 发送）…';

  const sendButtonLabel = sending
    ? isEn
      ? 'Sending…'
      : '发送中…'
    : activeDelivery?.mode === 'queue'
      ? isEn
        ? 'Queue'
        : '排队发送'
      : activeDelivery?.mode === 'steer'
        ? isEn
          ? 'Steer'
          : '插话发送'
        : isEn
          ? 'Send'
          : '发送';

  return (
    <div
      data-pier-ui=""
      data-pier-embed="session"
      data-pier-theme={theme}
      className={className ? `dlg-embed ${className}` : 'dlg-embed'}
    >
      {showHeader && (
        <header className="dlg-embed-head">
          <div className="dlg-embed-title-wrap">
            <strong className="dlg-embed-title">{detail?.session.title || sessionId}</strong>
            <span className={`dlg-embed-status is-${detail?.session.activity.state ?? 'unknown'}`}>
              {activityLabel(detail?.session.activity.state, locale)}
            </span>
            {!canCompose && pendingQuestions.length === 0 && detail && (
              <span className="dlg-embed-pill">{isEn ? 'Read-only' : '只读'}</span>
            )}
          </div>
          <div className="dlg-embed-actions">
            {(canCompose || pendingQuestions.length > 0) && detail?.interruptibleTurnId && (
              <button
                type="button"
                className="dlg-embed-btn is-danger"
                disabled={interrupting}
                onClick={() => void handleInterrupt()}
              >
                {interrupting ? (isEn ? 'Stopping…' : '中断中…') : isEn ? 'Stop' : '停止生成'}
              </button>
            )}
            <button
              type="button"
              className="dlg-embed-btn"
              disabled={loading}
              onClick={() => void loadDetail(false)}
            >
              {loading ? (isEn ? 'Loading…' : '加载中…') : isEn ? 'Refresh' : '刷新'}
            </button>
          </div>
        </header>
      )}

      {error && (
        <div className="dlg-embed-error" role="alert">
          {error}
        </div>
      )}

      <div
        ref={bodyRef}
        className="dlg-embed-body"
        data-testid="pier-embed-body"
        onScroll={(event) => {
          const el = event.currentTarget;
          const result = scrollGuardRef.current!.handleScroll(el, {
            hasEarlier,
            loading: loadingEarlier,
            hasError: Boolean(historyError),
            hasMessages: projectedMessages.length > 0,
          });
          setScrollable((prev) => (prev === result.scrollable ? prev : result.scrollable));
          if (result.shouldLoad) void loadEarlier(false);
        }}
        onWheel={(event) => {
          const el = event.currentTarget;
          if (
            scrollGuardRef.current!.handleWheel(el, event.deltaY, {
              hasEarlier,
              loading: loadingEarlier,
              hasError: Boolean(historyError),
              hasMessages: projectedMessages.length > 0,
            })
          ) {
            void loadEarlier(false);
          }
        }}
      >
        {loading && !detail ? (
          <div className="dlg-embed-loading">
            {isEn ? 'Loading session transcript…' : '正在加载会话内容…'}
          </div>
        ) : detail ? (
          <div ref={readingRef} className="dlg-embed-reading">
            {hasEarlier && (
              <div
                className="dlg-embed-history"
                data-testid="pier-embed-history"
                data-state={
                  loadingEarlier
                    ? 'loading'
                    : historyError
                      ? 'error'
                      : scrollable
                        ? 'auto'
                        : 'manual'
                }
              >
                {loadingEarlier ? (
                  <div className="dlg-embed-history-status" role="status" aria-live="polite">
                    <span className="dlg-embed-history-spinner" aria-hidden="true" />
                    <span>{isEn ? 'Loading earlier messages…' : '正在读取更早的消息…'}</span>
                  </div>
                ) : historyError ? (
                  <div className="dlg-embed-history-error" role="alert">
                    <span className="dlg-embed-history-error-text">{historyError}</span>
                    <button
                      type="button"
                      className="dlg-embed-history-retry"
                      data-testid="pier-embed-history-retry"
                      onClick={() => void loadEarlier(true)}
                    >
                      {isEn ? 'Retry' : '重试'}
                    </button>
                  </div>
                ) : !scrollable ? (
                  <button
                    type="button"
                    className="dlg-embed-history-btn is-fallback"
                    data-testid="pier-embed-history-trigger"
                    onClick={() => void loadEarlier(true)}
                  >
                    {isEn ? 'Load earlier messages' : '查看更早的消息'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="dlg-embed-history-btn is-subtle"
                    data-testid="pier-embed-history-trigger"
                    onClick={() => void loadEarlier(true)}
                  >
                    {isEn ? 'Scroll up for earlier messages' : '向上滚动加载更早消息'}
                  </button>
                )}
              </div>
            )}
            <MessageFlow
              sessionId={detail.session.id}
              agent={detail.session.agent}
              messages={projectedMessages}
              turns={projectedTurns}
              active={isRunning}
              client={client}
              toolBodyLoader={client}
              htmlRuntimeAssets={htmlRuntimeAssets}
              renderers={renderers}
              onOpenMention={onOpenMention}
              onOpenFile={onOpenFile}
            />
            <RunningBar activity={detail.session.activity} turns={projectedTurns} />
          </div>
        ) : null}
      </div>

      {detail && (
        <PlanDock
          sessionId={detail.session.id}
          messages={projectedMessages}
          turns={projectedTurns}
          active={Boolean(isRunning)}
          locale={locale}
          onOpenFile={onOpenFile}
        />
      )}

      {canReply && approvals.length > 0 && (
        <div
          className="dlg-embed-approvals"
          role="region"
          aria-label={isEn ? 'Pending approvals' : '待审批操作'}
        >
          {approvals.map((approval) => (
            <div key={approval.key} className="dlg-approval-card">
              <div className="dlg-approval-text">
                <strong>{approval.title}</strong>
                {approval.description && <p>{approval.description}</p>}
              </div>
              <div className="dlg-approval-actions">
                {approval.choices.includes('accept') && (
                  <button
                    type="button"
                    className="dlg-embed-btn is-primary"
                    disabled={decidingKey === approval.key}
                    onClick={() => void handleDecision(approval.key, 'accept')}
                  >
                    {isEn ? 'Approve' : '允许'}
                  </button>
                )}
                {approval.choices.includes('decline') && (
                  <button
                    type="button"
                    className="dlg-embed-btn"
                    disabled={decidingKey === approval.key}
                    onClick={() => void handleDecision(approval.key, 'decline')}
                  >
                    {isEn ? 'Decline' : '拒绝'}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {enableQuestions && mode !== 'read-only' && detail && (
        <PierQuestionCard
          requests={pendingQuestions}
          sessionId={sessionId}
          client={questionClient}
          locale={locale}
          embedded
          onAnswered={handleQuestionAnswered}
          onError={handleQuestionError}
        />
      )}

      {queuedMessages.length > 0 && (
        <details className="pier-delivery-queue" data-testid="pier-embed-queue-preview">
          <summary className="pier-delivery-queue-summary">
            <span className="pier-delivery-queue-count">
              {isEn ? `${queuedMessages.length} queued` : `已排队 ${queuedMessages.length} 条`}
            </span>
            <span className="pier-delivery-queue-next">
              {queuedMessages[0].text || (isEn ? 'Image' : '图片')}
            </span>
          </summary>
          <ol className="pier-delivery-queue-list">
            {queuedMessages.map((item) => (
              <li key={item.id}>{item.text || (isEn ? 'Image' : '图片')}</li>
            ))}
          </ol>
        </details>
      )}

      {canCompose ? (
        hasEnhancedComposer ? (
          <footer
            className={'pier-embed-composer-rich' + (draggingFiles ? ' is-dragging' : '')}
            onPaste={(e) => {
              if (!canAttachImages) return;
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                void attachFiles(files);
              }
            }}
            onDragOver={(e) => {
              if (!canAttachImages) return;
              if (e.dataTransfer.types.includes('Files')) {
                e.preventDefault();
                setDraggingFiles(true);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDraggingFiles(false);
              }
            }}
            onDrop={(e) => {
              setDraggingFiles(false);
              if (!canAttachImages) return;
              const files = Array.from(e.dataTransfer.files);
              if (files.length) {
                e.preventDefault();
                void attachFiles(files);
              }
            }}
          >
            {enableMentions && (
              <ComposerMentionPopover
                open={mentionPopoverOpen}
                candidates={mentionCandidates}
                selectedIds={selectedMentionIds}
                highlightedIndex={mentionIndex}
                loading={mentionsLoading}
                query={mentionQuery}
                locale={locale}
                onHighlight={setMentionIndex}
                onPick={pickMention}
                onClose={() => {
                  setMentionRange(null);
                  setMentionManualOpen(false);
                }}
              />
            )}

            {enableMentions && (
              <ComposerMentionChips
                mentions={mentions}
                locale={locale}
                disabled={sending}
                onOpenMention={onOpenMention}
                onRemove={(id) =>
                  setMentions((prev) => prev.filter((item) => item.sessionId !== id))
                }
              />
            )}

            {enableImages && (
              <ComposerImageStrip
                images={images}
                locale={locale}
                disabled={sending}
                onRemove={(id) => setImages((prev) => prev.filter((item) => item.id !== id))}
              />
            )}

            <textarea
              ref={textareaRef}
              className="dlg-embed-input"
              data-testid="pier-embed-input"
              rows={2}
              value={draft}
              placeholder={composerPlaceholder}
              disabled={sending}
              onChange={(e) => {
                const nextText = e.target.value;
                const caret = e.currentTarget.selectionStart ?? nextText.length;
                setDraft(nextText);
                if (enableMentions) {
                  const active = findActiveMentionQuery(nextText, caret);
                  setMentionRange(active);
                  if (active) {
                    setMentionManualOpen(false);
                    setMentionIndex(0);
                    if (workspaceSessions.length === 0) void loadWorkspaceSessions();
                  }
                }
              }}
              onClick={(e) => {
                if (!enableMentions) return;
                const caret = e.currentTarget.selectionStart ?? e.currentTarget.value.length;
                setMentionRange(findActiveMentionQuery(e.currentTarget.value, caret));
              }}
              onKeyDown={(e) => {
                if (mentionPopoverOpen && enableMentions) {
                  if (e.key === 'ArrowDown' && mentionCandidates.length > 0) {
                    e.preventDefault();
                    setMentionIndex((prev) => (prev + 1) % mentionCandidates.length);
                    return;
                  }
                  if (e.key === 'ArrowUp' && mentionCandidates.length > 0) {
                    e.preventDefault();
                    setMentionIndex(
                      (prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length,
                    );
                    return;
                  }
                  if (
                    (e.key === 'Enter' || e.key === 'Tab') &&
                    !e.nativeEvent.isComposing &&
                    mentionCandidates.length > 0
                  ) {
                    e.preventDefault();
                    const picked =
                      mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)];
                    if (picked) pickMention(picked);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setMentionRange(null);
                    setMentionManualOpen(false);
                    return;
                  }
                }
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />

            <div className="pier-composer-toolbar">
              <div className="pier-composer-tools">
                {enableImages && (
                  <>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={ACCEPT_COMPOSER_IMAGES}
                      multiple
                      hidden
                      data-testid="pier-embed-image-input"
                      onChange={(e) => {
                        const files = Array.from(e.currentTarget.files ?? []);
                        if (files.length) void attachFiles(files);
                        e.currentTarget.value = '';
                      }}
                    />
                    <button
                      type="button"
                      className="pier-tool-btn"
                      disabled={sending || !canAttachImages}
                      title={
                        canAttachImages
                          ? isEn
                            ? 'Attach images (or paste / drop)'
                            : '添加图片（支持粘贴或拖拽）'
                          : isEn
                            ? 'This session does not accept images'
                            : '当前会话不支持图片输入'
                      }
                      data-testid="pier-embed-image-btn"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {isEn ? 'Image' : '图片'}
                    </button>
                  </>
                )}

                {enableMentions && (
                  <button
                    type="button"
                    className={'pier-tool-btn' + (mentionPopoverOpen ? ' is-active' : '')}
                    disabled={sending}
                    title={isEn ? 'Mention workspace session (@)' : '提及同工作区会话 (@)'}
                    data-testid="pier-embed-mention-btn"
                    onClick={() => {
                      setMentionRange(null);
                      setMentionIndex(0);
                      setMentionManualOpen((prev) => {
                        const next = !prev;
                        if (next && workspaceSessions.length === 0) void loadWorkspaceSessions();
                        return next;
                      });
                    }}
                  >
                    @ {isEn ? 'Session' : '会话'}
                  </button>
                )}

                {enableReplyControls && (
                  <ComposerReplyControlsTrigger
                    catalog={replyCatalog}
                    permissionModes={permissionModes}
                    currentSettings={detail?.replySelection}
                    value={replySettings}
                    open={controlsOpen}
                    disabled={sending}
                    locale={locale}
                    onToggle={() => setControlsOpen((prev) => !prev)}
                  />
                )}

                {activeDelivery &&
                  (canSteer && canQueue ? (
                    <div
                      className="pier-delivery-switch"
                      role="group"
                      aria-label={isEn ? 'In-flight delivery mode' : '运行中发送模式'}
                      data-testid="pier-embed-delivery-switch"
                    >
                      <button
                        type="button"
                        className={
                          'pier-delivery-opt' +
                          (activeDelivery.mode === 'steer' ? ' is-active' : '')
                        }
                        aria-pressed={activeDelivery.mode === 'steer'}
                        disabled={sending}
                        title={isEn ? 'Guide the active turn immediately' : '立即插话引导当前轮次'}
                        data-testid="pier-embed-delivery-steer"
                        onClick={() => setDeliveryMode('steer')}
                      >
                        {isEn ? 'Steer' : '插话引导'}
                      </button>
                      <button
                        type="button"
                        className={
                          'pier-delivery-opt' +
                          (activeDelivery.mode === 'queue' ? ' is-active' : '')
                        }
                        aria-pressed={activeDelivery.mode === 'queue'}
                        disabled={sending}
                        title={
                          isEn
                            ? 'Queue to send after this turn finishes'
                            : '排入队列，当前轮次结束后自动发送'
                        }
                        data-testid="pier-embed-delivery-queue"
                        onClick={() => setDeliveryMode('queue')}
                      >
                        {isEn ? 'Queue' : '排队待发'}
                      </button>
                    </div>
                  ) : (
                    <span
                      className="pier-delivery-badge"
                      data-testid="pier-embed-delivery-badge"
                      data-delivery-mode={activeDelivery.mode}
                      title={
                        activeDelivery.mode === 'queue'
                          ? isEn
                            ? 'Messages will be queued until this turn finishes'
                            : '当前仅支持排队待发，轮次结束后自动发送'
                          : isEn
                            ? 'Messages will steer the active turn immediately'
                            : '当前仅支持插话引导，将立即补充到当前轮次'
                      }
                    >
                      {activeDelivery.mode === 'queue'
                        ? isEn
                          ? 'Queue'
                          : '排队待发'
                        : isEn
                          ? 'Steer'
                          : '插话引导'}
                    </span>
                  ))}
              </div>

              <button
                type="button"
                className="dlg-embed-btn is-primary"
                data-testid="pier-embed-send-btn"
                data-delivery-mode={activeDelivery?.mode ?? 'normal'}
                disabled={sending || !canSendPayload}
                onClick={() => void handleSend()}
              >
                {sendButtonLabel}
              </button>
            </div>

            {enableReplyControls && controlsOpen && (
              <ComposerReplyControlsDrawer
                catalog={replyCatalog}
                permissionModes={permissionModes}
                currentSettings={detail?.replySelection}
                value={replySettings}
                configurable={detail?.canConfigureReply !== false}
                loading={controlsLoading}
                disabled={sending}
                locale={locale}
                onChange={setReplySettings}
                onClose={() => setControlsOpen(false)}
              />
            )}
          </footer>
        ) : (
          <footer className="dlg-embed-composer">
            <textarea
              ref={textareaRef}
              className="dlg-embed-input"
              data-testid="pier-embed-input"
              rows={2}
              value={draft}
              placeholder={composerPlaceholder}
              disabled={sending}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <button
              type="button"
              className="dlg-embed-btn is-primary"
              data-testid="pier-embed-send-btn"
              disabled={sending || !draft.trim()}
              onClick={() => void handleSend()}
            >
              {sending ? (isEn ? 'Sending…' : '发送中…') : isEn ? 'Send' : '发送'}
            </button>
          </footer>
        )
      ) : (
        detail &&
        pendingQuestions.length === 0 && (
          <footer className="dlg-embed-readonly">
            {detail.access.mode === 'read-only'
              ? detail.access.reason
              : isEn
                ? 'Read-only embedded mode.'
                : '当前处于只读嵌入模式，仅可查看会话进展。'}
          </footer>
        )
      )}
    </div>
  );
}
