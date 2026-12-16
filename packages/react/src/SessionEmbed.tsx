import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { PierClient, PierClientError, type SharedEventStream } from '@ai-pier/sdk';
import { MessageFlow, type MessageRenderers } from './MessageFlow.tsx';
import { RunningBar } from './RunningBar.tsx';
import {
  ACCEPT_COMPOSER_IMAGES,
  addMentionItem,
  compactReplySettings,
  findActiveMentionQuery,
  insertMentionIntoText,
  rankMentionCandidates,
  readComposerImages,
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
import { authErrorStatus, makeUuid, type PierLocale } from './primitives/shared.ts';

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
    Pick<PierClient, 'list' | 'replyModels' | 'sessionPermissionModes' | 'permissionModes'>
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
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Called on HTTP 401/403 so the host can issue a fresh token; returning a new token retries automatically. */
  onTokenExpired?: () => void | Promise<string | undefined>;
  /** Fired after a reply is acknowledged by the origin device. */
  onSent?: (receipt: Receipt) => void;
  /** Invoked when the user clicks an inline or trailing @session mention chip. */
  onOpenMention?: (mention: ParsedSessionMention) => void;
  /** Fired on read/send/SSE errors. */
  onError?: (error: Error) => void;
  className?: string;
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
  locale = 'zh',
  onTokenExpired,
  onSent,
  onOpenMention,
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
  const [live, setLive] = useState<LiveConversation | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [decidingKey, setDecidingKey] = useState('');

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
      if (!silent) setLoading(true);
      setError('');
      try {
        const next = await client.read(sessionId, { recentTurns, toolBodies: 'on-demand' });
        setDetail(next);
        if (next.session.activity.state === 'waiting-approval' && next.canReview) {
          const list = await client.approvals(sessionId).catch(() => []);
          setApprovals(list);
        } else {
          setApprovals([]);
        }
      } catch (cause) {
        if (await handleAuthError(cause)) return;
        const err =
          cause instanceof Error
            ? cause
            : new Error(isEn ? 'Failed to load session' : '读取会话失败');
        setError(err.message);
        onError?.(err);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [client, sessionId, recentTurns, handleAuthError, onError, isEn],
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

  useEffect(() => {
    setDetail(null);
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
      detailCanConfigure !== false && client.replyModels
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

  const projectedMessages = useMemo(() => {
    if (!detail) return [];
    return applyLiveConversation(detail, live ?? undefined).messages;
  }, [detail, live]);

  const canReply = mode !== 'read-only' && detail?.access.mode === 'reply';
  const isRunning = detail?.session.activity.state === 'running';
  const canAttachImages = enableImages && detail?.acceptsImages !== false;
  const hasEnhancedComposer = enableMentions || enableImages || enableReplyControls;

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
    if (!canSendPayload || sending || !canReply) return;
    setSending(true);
    setError('');
    setMentionRange(null);
    setMentionManualOpen(false);
    try {
      const sendOptions: {
        images?: ReturnType<typeof toReplyImages>;
        mentions?: SessionMention[];
        settings?: ReplySettings;
      } = {};
      if (enableImages && images.length > 0) {
        sendOptions.images = toReplyImages(images);
      }
      if (enableMentions && mentions.length > 0) {
        sendOptions.mentions = mentions;
      }
      if (enableReplyControls) {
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

  const composerPlaceholder = enableMentions
    ? isEn
      ? 'Write a reply… Type @ to mention a session (Cmd/Ctrl + Enter to send)'
      : '输入追问内容，输入 @ 可引用会话（Cmd/Ctrl + Enter 发送）…'
    : isEn
      ? 'Write a reply (Cmd/Ctrl + Enter to send)…'
      : '输入追问内容（Cmd/Ctrl + Enter 发送）…';

  return (
    <div
      data-pier-ui=""
      data-pier-embed="session"
      className={className ? `dlg-embed ${className}` : 'dlg-embed'}
    >
      {showHeader && (
        <header className="dlg-embed-head">
          <div className="dlg-embed-title-wrap">
            <strong className="dlg-embed-title">{detail?.session.title || sessionId}</strong>
            <span className={`dlg-embed-status is-${detail?.session.activity.state ?? 'unknown'}`}>
              {activityLabel(detail?.session.activity.state, locale)}
            </span>
            {!canReply && detail && (
              <span className="dlg-embed-pill">{isEn ? 'Read-only' : '只读'}</span>
            )}
          </div>
          <div className="dlg-embed-actions">
            {canReply && detail?.interruptibleTurnId && (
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

      <div className="dlg-embed-body">
        {loading && !detail ? (
          <div className="dlg-embed-loading">
            {isEn ? 'Loading session transcript…' : '正在加载会话内容…'}
          </div>
        ) : detail ? (
          <>
            <MessageFlow
              sessionId={detail.session.id}
              agent={detail.session.agent}
              messages={projectedMessages}
              turns={detail.turns}
              active={isRunning}
              client={client}
              toolBodyLoader={client}
              htmlRuntimeAssets={htmlRuntimeAssets}
              renderers={renderers}
              onOpenMention={onOpenMention}
            />
            <RunningBar activity={detail.session.activity} turns={detail.turns} />
          </>
        ) : null}
      </div>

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

      {canReply ? (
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
              </div>

              <button
                type="button"
                className="dlg-embed-btn is-primary"
                data-testid="pier-embed-send-btn"
                disabled={sending || !canSendPayload}
                onClick={() => void handleSend()}
              >
                {sending ? (isEn ? 'Sending…' : '发送中…') : isEn ? 'Send' : '发送'}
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
        detail && (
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
