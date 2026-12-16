import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Approval,
  Decision,
  Detail,
  LiveConversation,
  ParsedSessionMention,
  Receipt,
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { MessageFlow, type MessageRenderers } from './MessageFlow.tsx';
import { RunningBar } from './RunningBar.tsx';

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
>;

export interface PierSessionEmbedProps {
  /** Pre-configured PierClient (or compatible structural client; takes precedence over `hubOrigin` / `token`). */
  client?: PierSessionEmbedClient;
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

function authErrorStatus(cause: unknown): number | undefined {
  if (cause instanceof PierClientError) return cause.status;
  if (typeof cause === 'object' && cause !== null && 'status' in cause) {
    const status = (cause as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

type Uuid = `${string}-${string}-${string}-${string}-${string}`;

function makeUuid(): Uuid {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  }) as Uuid;
}

function activityLabel(state?: string): string {
  switch (state) {
    case 'running':
      return '运行中';
    case 'waiting-approval':
      return '待审批';
    case 'waiting-input':
      return '待输入';
    case 'failed':
      return '执行失败';
    case 'interrupted':
      return '已中断';
    case 'idle':
      return '空闲';
    default:
      return '已连接';
  }
}

export function PierSessionEmbed({
  client: givenClient,
  hubOrigin,
  token: propToken,
  fetch: customFetch,
  sessionId,
  mode = 'auto',
  recentTurns = 10,
  htmlRuntimeAssets,
  renderers,
  showHeader = true,
  onTokenExpired,
  onSent,
  onOpenMention,
  onError,
  className,
}: PierSessionEmbedProps) {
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

  const client = useMemo(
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
        const err = cause instanceof Error ? cause : new Error('读取会话失败');
        setError(err.message);
        onError?.(err);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [client, sessionId, recentTurns, handleAuthError, onError],
  );

  useEffect(() => {
    setDetail(null);
    setLive(null);
    setApprovals([]);
    void loadDetail(false);
  }, [loadDetail]);

  useEffect(() => {
    let detailTimer: ReturnType<typeof setTimeout> | undefined;
    let liveTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = client.subscribe(
      (event) => {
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
      },
      {
        session: sessionId,
        onError: (_message, closed, status) => {
          if (closed && (status === 401 || status === 403)) {
            void handleAuthError(new PierClientError('unauthorized', '授权已失效', status));
          }
        },
      },
    );
    return () => {
      if (detailTimer) clearTimeout(detailTimer);
      if (liveTimer) clearTimeout(liveTimer);
      stop();
    };
  }, [client, sessionId, loadDetail, handleAuthError]);

  const projectedMessages = useMemo(() => {
    if (!detail) return [];
    return applyLiveConversation(detail, live ?? undefined).messages;
  }, [detail, live]);

  const canReply = mode !== 'read-only' && detail?.access.mode === 'reply';
  const isRunning = detail?.session.activity.state === 'running';

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending || !canReply) return;
    setSending(true);
    setError('');
    try {
      const receipt = await client.send(sessionId, text, makeUuid());
      setDraft('');
      onSent?.(receipt);
      void loadDetail(true);
    } catch (cause) {
      if (await handleAuthError(cause)) return;
      const err = cause instanceof Error ? cause : new Error('发送消息失败');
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
      const err = cause instanceof Error ? cause : new Error('中断执行失败');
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
      const err = cause instanceof Error ? cause : new Error('提交审批决定失败');
      setError(err.message);
      onError?.(err);
    } finally {
      setDecidingKey('');
    }
  };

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
              {activityLabel(detail?.session.activity.state)}
            </span>
            {!canReply && detail && <span className="dlg-embed-pill">只读</span>}
          </div>
          <div className="dlg-embed-actions">
            {canReply && detail?.interruptibleTurnId && (
              <button
                type="button"
                className="dlg-embed-btn is-danger"
                disabled={interrupting}
                onClick={() => void handleInterrupt()}
              >
                {interrupting ? '中断中…' : '停止生成'}
              </button>
            )}
            <button
              type="button"
              className="dlg-embed-btn"
              disabled={loading}
              onClick={() => void loadDetail(false)}
            >
              {loading ? '加载中…' : '刷新'}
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
          <div className="dlg-embed-loading">正在加载会话内容…</div>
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
        <div className="dlg-embed-approvals" role="region" aria-label="待审批操作">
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
                    允许
                  </button>
                )}
                {approval.choices.includes('decline') && (
                  <button
                    type="button"
                    className="dlg-embed-btn"
                    disabled={decidingKey === approval.key}
                    onClick={() => void handleDecision(approval.key, 'decline')}
                  >
                    拒绝
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {canReply ? (
        <footer className="dlg-embed-composer">
          <textarea
            className="dlg-embed-input"
            rows={2}
            value={draft}
            placeholder="输入追问内容（Cmd/Ctrl + Enter 发送）…"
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
            disabled={sending || !draft.trim()}
            onClick={() => void handleSend()}
          >
            {sending ? '发送中…' : '发送'}
          </button>
        </footer>
      ) : (
        detail && (
          <footer className="dlg-embed-readonly">
            {detail.access.mode === 'read-only'
              ? detail.access.reason
              : '当前处于只读嵌入模式，仅可查看会话进展。'}
          </footer>
        )
      )}
    </div>
  );
}
