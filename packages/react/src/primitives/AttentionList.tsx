import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AttentionItem, AttentionSnapshot } from '@ai-pier/core';
import { createSharedEventStream, type PierClient, type SharedEventStream } from '@ai-pier/sdk';
import {
  formatError,
  formatRelativeTime,
  usePierClient,
  type PierConnectionProps,
  type PierLocale,
} from './shared.ts';

export type PierAttentionListClient = Pick<PierClient, 'attention' | 'dismissAttention'> &
  Partial<Pick<PierClient, 'restoreAttention' | 'subscribe'>>;

export interface PierAttentionListProps extends PierConnectionProps<PierAttentionListClient> {
  /** Optional shared SSE stream from `createSharedEventStream(client)` for live updates. */
  eventStream?: SharedEventStream;
  /** Restrict attention query to a specific list of session IDs. */
  sessionIds?: readonly string[];
  /** Controlled attention items (when supplied, skips fetching `/api/attention`). */
  items?: readonly AttentionItem[];
  /** Controlled selected item ID or session ID to highlight. */
  selectedId?: string;
  /** Subscribe to live SSE updates when using uncontrolled mode (default true). */
  live?: boolean;
  /** Show compact header with badge count and refresh button (default true). */
  showHeader?: boolean;
  /** Show restore button when dismissed failed items exist (default true). */
  showRestoreDismissed?: boolean;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Invoked when a user selects an attention item. */
  onSelectSession?: (sessionId: string, item: AttentionItem) => void;
  /** Optional explicit action callback for non-dismissible items (defaults to `onSelectSession`). */
  onAction?: (item: AttentionItem) => void;
  /** Invoked after a dismissible (failed) item is dismissed. */
  onDismiss?: (item: AttentionItem) => void;
  /** Fired on fetch or dismissal errors. */
  onError?: (error: Error) => void;
  className?: string;
}

function reasonLabel(reason: string, locale: PierLocale): string {
  const isEn = locale === 'en';
  switch (reason) {
    case 'waiting-approval':
      return isEn ? 'Approval' : '待审批';
    case 'waiting-input':
      return isEn ? 'Input' : '待输入';
    case 'failed':
      return isEn ? 'Failed' : '执行失败';
    case 'needs-human':
      return isEn ? 'Needs Human' : '需人工介入';
    default:
      return reason;
  }
}

function reasonTone(item: AttentionItem): 'danger' | 'warning' | 'info' {
  if (item.reason === 'failed') return 'danger';
  if (
    item.severity === 'urgent' ||
    item.reason === 'waiting-approval' ||
    item.reason === 'waiting-input' ||
    item.reason === 'needs-human'
  ) {
    return 'warning';
  }
  return 'info';
}

function metaString(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function PierAttentionList({
  client: givenClient,
  eventStream,
  hubOrigin,
  token,
  fetch: customFetch,
  theme,
  sessionIds,
  items: controlledItems,
  selectedId,
  live = true,
  showHeader = true,
  showRestoreDismissed = true,
  locale = 'zh',
  onSelectSession,
  onAction,
  onDismiss,
  onError,
  className,
}: PierAttentionListProps) {
  const isEn = locale === 'en';
  const client = usePierClient(givenClient, hubOrigin, token, customFetch);
  const controlled = controlledItems !== undefined;

  const [snapshot, setSnapshot] = useState<AttentionSnapshot | null>(null);
  const [loading, setLoading] = useState(!controlled);
  const [error, setError] = useState('');
  const [dismissingId, setDismissingId] = useState('');
  const [restoring, setRestoring] = useState(false);
  const loadSeqRef = useRef(0);

  const sessionIdsKey = useMemo(
    () => (sessionIds === undefined ? '' : sessionIds.join('\0')),
    [sessionIds],
  );
  const stableSessionIds = useMemo(
    () => (sessionIds === undefined ? undefined : sessionIdsKey ? sessionIdsKey.split('\0') : []),
    [sessionIds, sessionIdsKey],
  );

  const load = useCallback(
    async (silent = false) => {
      if (controlled) return;
      const seq = ++loadSeqRef.current;
      if (!silent) setLoading(true);
      setError('');
      try {
        const next = await client.attention({ sessionIds: stableSessionIds });
        if (loadSeqRef.current !== seq) return;
        setSnapshot(next);
      } catch (cause) {
        if (loadSeqRef.current !== seq) return;
        const err = new Error(
          formatError(cause, isEn ? 'Failed to load attention queue' : '读取待介入列表失败'),
        );
        setError(err.message);
        onError?.(err);
      } finally {
        if (!silent && loadSeqRef.current === seq) setLoading(false);
      }
    },
    [controlled, client, stableSessionIds, isEn, onError],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (controlled || !live) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void load(true);
      }, 200);
    };

    if (eventStream) {
      const stop = eventStream.subscribe(
        (event) => {
          if (
            event.type === 'session.activity' ||
            event.type === 'approval.requested' ||
            event.type === 'approval.resolved' ||
            event.type === 'turn.completed' ||
            event.type === 'turn.failed' ||
            event.type.startsWith('plugin.')
          ) {
            scheduleRefresh();
          }
        },
        {
          sessionIds: stableSessionIds,
          onCatalog: scheduleRefresh,
          onPluginEvent: scheduleRefresh,
        },
      );
      return () => {
        if (timer) clearTimeout(timer);
        stop();
      };
    }

    if (!client.subscribe) return;
    const ownedStream = createSharedEventStream({
      subscribe: (onEvent, opts) =>
        client.subscribe!(onEvent, {
          ...opts,
          onPluginEvent: () => scheduleRefresh(),
        }),
    });
    const stop = ownedStream.subscribe(
      (event) => {
        if (
          event.type === 'session.activity' ||
          event.type === 'approval.requested' ||
          event.type === 'approval.resolved' ||
          event.type === 'turn.completed' ||
          event.type === 'turn.failed' ||
          event.type.startsWith('plugin.')
        ) {
          scheduleRefresh();
        }
      },
      {
        sessionIds: stableSessionIds,
        onCatalog: scheduleRefresh,
      },
    );
    return () => {
      if (timer) clearTimeout(timer);
      stop();
      ownedStream.close();
    };
  }, [controlled, live, eventStream, client, stableSessionIds, load]);

  const items = controlled ? controlledItems : (snapshot?.items ?? []);
  const dismissedCount = controlled ? 0 : Object.keys(snapshot?.dismissals ?? {}).length;

  const handleDismiss = async (item: AttentionItem) => {
    if (!item.dismissible || !item.sessionId || dismissingId) return;
    setDismissingId(item.id);
    setError('');
    try {
      const dismissals = await client.dismissAttention([
        { sessionId: item.sessionId, updatedAt: item.at || new Date().toISOString() },
      ]);
      if (!controlled) {
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                items: prev.items.filter((entry) => entry.id !== item.id),
                total: Math.max(0, prev.total - 1),
                dismissals,
              }
            : prev,
        );
      }
      onDismiss?.(item);
      if (!controlled) void load(true);
    } catch (cause) {
      const err = new Error(formatError(cause, isEn ? 'Failed to dismiss item' : '忽略失败项失败'));
      setError(err.message);
      onError?.(err);
    } finally {
      setDismissingId('');
    }
  };

  const handleRestore = async () => {
    if (!client.restoreAttention || restoring) return;
    setRestoring(true);
    setError('');
    try {
      await client.restoreAttention(stableSessionIds);
      await load(true);
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to restore dismissed items' : '恢复已忽略项失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setRestoring(false);
    }
  };

  return (
    <section
      data-pier-ui=""
      data-pier-primitive="attention-list"
      data-pier-theme={theme}
      className={className ? `pier-card ${className}` : 'pier-card'}
      aria-label={isEn ? 'Needs attention' : '待介入列表'}
    >
      {showHeader && (
        <header className="pier-card-head">
          <div className="pier-card-head-title">
            <h3>{isEn ? 'Needs Attention' : '待介入'}</h3>
            <span className={'pier-badge' + (items.length > 0 ? ' is-warning' : '')}>
              {items.length}
            </span>
          </div>
          <div className="pier-card-head-actions">
            {showRestoreDismissed && dismissedCount > 0 && client.restoreAttention && (
              <button
                type="button"
                className="pier-btn is-subtle"
                disabled={restoring}
                data-testid="pier-attention-restore"
                onClick={() => void handleRestore()}
              >
                {restoring
                  ? isEn
                    ? 'Restoring…'
                    : '恢复中…'
                  : isEn
                    ? `Restore (${dismissedCount})`
                    : `恢复已忽略 (${dismissedCount})`}
              </button>
            )}
            {!controlled && (
              <button
                type="button"
                className="pier-btn"
                disabled={loading}
                data-testid="pier-attention-refresh"
                onClick={() => void load(false)}
              >
                {loading ? (isEn ? 'Refreshing…' : '刷新中…') : isEn ? 'Refresh' : '刷新'}
              </button>
            )}
          </div>
        </header>
      )}

      {error && (
        <div className="pier-alert is-danger" role="alert">
          {error}
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="pier-empty-box">
          {isEn ? 'Checking active sessions…' : '正在检查待介入会话…'}
        </div>
      ) : items.length === 0 ? (
        <div className="pier-empty-box" data-testid="pier-attention-empty">
          {isEn ? 'All clear — nothing requires intervention.' : '一切正常，暂无待介入项。'}
        </div>
      ) : (
        <ul className="pier-list" role="list" data-testid="pier-attention-items">
          {items.map((item) => {
            const tone = reasonTone(item);
            const targetSessionId = item.sessionId ?? item.resourceId ?? item.id;
            const selected =
              selectedId !== undefined &&
              (selectedId === item.id ||
                (item.sessionId !== undefined && selectedId === item.sessionId));
            const deviceName = metaString(item.metadata, 'deviceName');
            const agentLabel =
              metaString(item.metadata, 'agentLabel') ?? metaString(item.metadata, 'agent');
            return (
              <li
                key={item.id}
                className={'pier-attention-row' + (selected ? ' is-selected' : '')}
                data-testid="pier-attention-item"
                data-reason={item.reason}
              >
                <button
                  type="button"
                  className="pier-attention-main"
                  onClick={() => onSelectSession?.(targetSessionId, item)}
                >
                  <span className="pier-attention-top">
                    <span className={`pier-status-dot is-${tone}`} aria-hidden="true" />
                    <span className={`pier-tag is-${tone}`}>
                      {reasonLabel(item.reason, locale)}
                    </span>
                    {item.source !== 'core' && <span className="pier-pill">{item.source}</span>}
                    <strong className="pier-attention-title">{item.title}</strong>
                  </span>
                  {item.summary && <p className="pier-attention-summary">{item.summary}</p>}
                  <span className="pier-row-meta">
                    {agentLabel && <span>{agentLabel}</span>}
                    {deviceName && <span>{deviceName}</span>}
                    {item.at && <span>{formatRelativeTime(item.at, locale)}</span>}
                  </span>
                </button>
                <div className="pier-attention-actions">
                  {item.dismissible && item.sessionId ? (
                    <button
                      type="button"
                      className="pier-btn is-subtle pier-attention-dismiss"
                      disabled={dismissingId === item.id}
                      data-testid="pier-attention-dismiss"
                      aria-label={isEn ? `Dismiss ${item.title}` : `忽略 ${item.title}`}
                      onClick={() => void handleDismiss(item)}
                    >
                      {dismissingId === item.id
                        ? isEn
                          ? '…'
                          : '处理中'
                        : isEn
                          ? 'Dismiss'
                          : '忽略'}
                    </button>
                  ) : (
                    (onAction || onSelectSession) && (
                      <button
                        type="button"
                        className="pier-btn is-subtle"
                        data-testid="pier-attention-handle"
                        aria-label={isEn ? `Handle ${item.title}` : `去处理 ${item.title}`}
                        onClick={() =>
                          onAction ? onAction(item) : onSelectSession?.(targetSessionId, item)
                        }
                      >
                        {isEn ? 'Handle' : '去处理'}
                      </button>
                    )
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
