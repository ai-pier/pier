import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  historyLimits,
  type Detail,
  type SessionShareStatus,
  type ToolBodyRef,
} from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { PlanDock, RunningBar, UserBubbleMarkdown } from '@ai-pier/react';
import { createPierLifecycle, isPierAccessDenied } from '@ai-pier/sdk/lifecycle';
import { ActivityBadge } from './ActivityBadge.tsx';
import { AgentLogo, BrandMark } from './AgentLogo.tsx';
import { Composer } from './Composer.tsx';
import { ConnectionBanner } from './ConnectionBanner.tsx';
import { Icon } from './Icon.tsx';
import { SessionCards } from './SessionCards.tsx';
import { Transcript, userPrompts } from './Thread.tsx';
import { useLocale } from './i18n.tsx';
import { useEditorMarkdown, useTheme } from './orchestration.ts';
import { PierKeysContext } from './pier-cache.ts';
import { useSubmissionPreviews } from './useSessionSend.ts';
import { useTranscriptHistory } from './useTranscriptHistory.ts';
import {
  clearShareSession,
  isStaleNetworkFailure,
  problem,
  readShareSession,
  securePasswordPage,
  storeShareSession,
  type StoredShareAccess,
} from './environment.ts';

function SubmissionHandoff({
  detail,
  children,
}: {
  detail: Detail;
  children(view: ReturnType<typeof useSubmissionPreviews>): ReactNode;
}) {
  return children(useSubmissionPreviews(detail));
}

const expiryDateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function describeExpiry(expiresAt: string | null) {
  if (!expiresAt) return '永久有效';
  const at = new Date(expiresAt);
  return Number.isNaN(at.getTime()) ? '限时有效' : `${expiryDateFormat.format(at)} 到期`;
}

function ShareGate({
  shareId,
  notice,
  onUnlocked,
}: {
  shareId: string;
  notice?: string;
  onUnlocked(grant: StoredShareAccess): void;
}) {
  const publicClient = useMemo(() => new PierClient(), []);
  const [status, setStatus] = useState<
    | { state: 'loading' }
    | { state: 'ready'; info: SessionShareStatus }
    | { state: 'unavailable'; message: string }
  >({ state: 'loading' });
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loginError, setLoginError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setStatus({ state: 'loading' });
    void publicClient
      .shareStatus(shareId, { signal: controller.signal })
      .then((info) => {
        if (!controller.signal.aborted) setStatus({ state: 'ready', info });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message =
          error instanceof PierClientError ? error.message : '该分享链接无效、已过期或已被撤销。';
        setStatus({ state: 'unavailable', message });
      });
    return () => controller.abort();
  }, [publicClient, shareId]);

  async function submit() {
    if (submitting || !password || !securePasswordPage()) return;
    setSubmitting(true);
    setLoginError('');
    try {
      const result = await publicClient.loginShare(shareId, password);
      setPassword('');
      onUnlocked(result);
    } catch (error: unknown) {
      if (error instanceof PierClientError && error.status === 404) {
        setStatus({ state: 'unavailable', message: error.message });
      } else {
        setLoginError(
          error instanceof PierClientError ? error.message : '验证失败，请重新输入密码。',
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="gate-shell">
      <main className="gate">
        <div className="gate-brand">
          <BrandMark size={34} />
          <div className="gate-brand-meta">
            <strong lang="en">AI Pier</strong>
            <small>单会话加密分享 · 独立隔离访问</small>
          </div>
        </div>
        <h1>{status.state === 'unavailable' ? '分享链接不可用' : '输入密码查看分享会话'}</h1>
        {status.state === 'loading' ? (
          <p role="status">正在核验分享链接…</p>
        ) : status.state === 'unavailable' ? (
          <p role="alert">{status.message}</p>
        ) : (
          <>
            <p>此链接仅开放指定单个会话的访问权限，无法查看工作区中的其他会话或设备。</p>
            <div className="share-gate-meta">
              <span className="tier-tag">
                <Icon name="lock" size={11} />
                <span>{status.info.mode === 'reply' ? '允许续聊' : '仅查看'}</span>
              </span>
              <span>{describeExpiry(status.info.expiresAt)}</span>
            </div>
            {notice && <p role="alert">{notice}</p>}
            <form
              className="password-form"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <label htmlFor="share-password">分享密码</label>
              <input
                id="share-password"
                type="password"
                autoComplete="off"
                placeholder="输入分享密码"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={submitting || !securePasswordPage()}
              />
              {!securePasswordPage() && <p role="alert">请使用 HTTPS 地址访问后再输入分享密码。</p>}
              {loginError && <p role="alert">{loginError}</p>}
              <button
                className="gate-confirm"
                type="submit"
                disabled={submitting || !password || !securePasswordPage()}
              >
                {submitting ? '正在验证…' : '进入会话'}
              </button>
            </form>
          </>
        )}
      </main>
    </div>
  );
}

function SharedSessionReader({
  shareId,
  grant,
  client,
  queries,
  theme,
  editorMarkdown,
  onToggleTheme,
  onRevoked,
  onSignOut,
}: {
  shareId: string;
  grant: StoredShareAccess;
  client: PierClient;
  queries: QueryClient;
  theme: 'light' | 'dark';
  editorMarkdown: boolean;
  onToggleTheme(): void;
  onRevoked(): void;
  onSignOut(): void;
}) {
  const { isEn } = useLocale();
  const [sseDisconnected, setSseDisconnected] = useState(false);
  const [browserOnline, setBrowserOnline] = useState(
    () => typeof navigator === 'undefined' || navigator.onLine,
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const [jump, setJump] = useState<{ sessionId: string; messageId: string }>();
  const directory = useRef<HTMLDetailsElement>(null);

  const lifecycle = useMemo(
    () =>
      createPierLifecycle<Detail, never>(
        {
          read: client.read.bind(client),
          readHistory: client.readHistory.bind(client),
          readToolBody: client.readToolBody.bind(client),
          readLive: client.readLive.bind(client),
          operation: client.operation.bind(client),
          subscribe: client.subscribe.bind(client),
        },
        queries,
        { scope: 'pier-share:' + shareId },
      ),
    [client, queries, shareId],
  );

  const toolBodyLoader = useMemo(
    () => ({
      readToolBody: (id: string, ref: ToolBodyRef) =>
        queries.fetchQuery(lifecycle.toolBodyOptions(id, ref)),
    }),
    [queries, lifecycle],
  );

  useEffect(
    () =>
      lifecycle.watch({
        session: grant.sessionId,
        onConnection: (conn) => {
          if (conn.state === 'closed' && (conn.status === 401 || conn.status === 403)) {
            onRevoked();
            return;
          }
          setSseDisconnected(conn.state === 'reconnecting' || conn.state === 'closed');
        },
      }),
    [lifecycle, grant.sessionId, onRevoked, retryNonce],
  );

  const retryConnection = useCallback(() => {
    setRetryNonce((nonce) => nonce + 1);
    void queries.invalidateQueries({ queryKey: lifecycle.keys.session(grant.sessionId) });
  }, [queries, lifecycle, grant.sessionId]);

  const sseDisconnectedRef = useRef(sseDisconnected);
  sseDisconnectedRef.current = sseDisconnected;

  useEffect(() => {
    const goOnline = () => {
      setBrowserOnline(true);
      retryConnection();
    };
    const goOffline = () => setBrowserOnline(false);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && sseDisconnectedRef.current) {
        retryConnection();
      }
    };
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [retryConnection]);

  const connectionStatus: 'online' | 'offline' | 'reconnecting' = !browserOnline
    ? 'offline'
    : sseDisconnected
      ? 'reconnecting'
      : 'online';
  const disconnected = connectionStatus !== 'online';

  const detail = useQuery(
    lifecycle.detailOptions(grant.sessionId, {
      recentTurns: historyLimits.recentTurns,
      toolBodies: 'on-demand',
    }),
  );
  const liveEnabled = !!detail.data?.liveVersion;
  const live = useQuery({ ...lifecycle.liveOptions(grant.sessionId), enabled: liveEnabled });

  useEffect(() => {
    const err = detail.error ?? live.error;
    if (err instanceof PierClientError && (err.status === 401 || err.status === 403)) {
      onRevoked();
    }
  }, [detail.error, live.error, onRevoked]);

  const forbidden = isPierAccessDenied(detail.error) || isPierAccessDenied(live.error);
  const head = forbidden ? undefined : detail.data;
  const stale = !!detail.error;
  const transportError = detail.error ?? live.error;
  const suppressNetworkError = isStaleNetworkFailure(disconnected, !!head, transportError);
  const { page, earlier } = useTranscriptHistory(head, lifecycle.historyOptions);
  const transcript = useMemo(
    () =>
      head &&
      page &&
      applyLiveConversation(
        {
          ...head,
          messages: page.messages,
          turns: page.turns,
          history: page.history,
        },
        live.data,
      ),
    [head, page, live.data],
  );
  const prompts = useMemo(() => (page ? userPrompts(page.messages) : []), [page?.messages]);
  const session = head?.session;
  const hasStatus =
    !!session &&
    (!!session.activity.waiting?.length ||
      (session.activity.state !== 'idle' && session.activity.state !== 'unknown'));
  const jumpTo = (messageId: string) => setJump({ sessionId: grant.sessionId, messageId });

  return (
    <PierKeysContext.Provider value={lifecycle.keys}>
      <div className="shared-shell">
        <header className="shared-topbar">
          <div className="shared-topbar-left">
            <BrandMark size={22} />
            <span className="shared-topbar-sep" aria-hidden="true" />
            {session && <AgentLogo agent={session.agent} label={session.agentLabel} size="sm" />}
            <h1 data-testid="thread-title" title={session?.title}>
              {session?.title || '分享会话'}
            </h1>
            <span className="tier-tag" data-testid="share-mode-tag">
              {grant.mode === 'reply' ? '可续聊分享' : '只读分享'}
            </span>
            {disconnected && session ? (
              <span
                className="activity activity-disconnected"
                data-activity="disconnected"
                data-testid="connection-status"
                title={isEn ? 'Status sync paused' : '状态待同步'}
              >
                <i aria-hidden="true" />
                {isEn ? 'Disconnected' : '连接已断开'}
              </span>
            ) : (
              hasStatus && session && <ActivityBadge activity={session.activity} compact />
            )}
          </div>

          <div className="shared-topbar-right">
            {prompts.length > 0 && (
              <details className="head-menu" ref={directory}>
                <summary className="icon-button" aria-label="对话目录" title="对话目录">
                  <Icon name="list" size={15} />
                </summary>
                <nav aria-label="对话目录">
                  {prompts.map((m, i) => (
                    <button
                      type="button"
                      key={m.id}
                      onClick={() => {
                        directory.current!.open = false;
                        jumpTo(m.id);
                      }}
                    >
                      <small>{i + 1}</small>
                      <span>{m.text}</span>
                    </button>
                  ))}
                </nav>
              </details>
            )}
            <button
              type="button"
              className="icon-button"
              aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
              title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
              onClick={onToggleTheme}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
            </button>
            <button type="button" className="btn" onClick={onSignOut}>
              退出访问
            </button>
          </div>
        </header>

        {disconnected && (
          <ConnectionBanner
            kind={connectionStatus === 'offline' ? 'offline' : 'reconnecting'}
            onRetry={retryConnection}
          />
        )}

        <main className="thread shared-thread" aria-label="分享会话">
          {transportError && !suppressNetworkError && (
            <div role="alert" className="detail-error problem">
              {problem(transportError, isEn ? 'en' : 'zh')}{' '}
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  void queries.invalidateQueries({
                    queryKey: lifecycle.keys.session(grant.sessionId),
                  })
                }
              >
                {isEn ? 'Refresh' : '刷新'}
              </button>
            </div>
          )}
          {head && transcript ? (
            <SubmissionHandoff detail={transcript} key={'shared-submission-' + grant.sessionId}>
              {(submissionView) => (
                <>
                  <SessionCards
                    detail={transcript}
                    client={client}
                    canReply={grant.mode === 'reply' && head.access.mode === 'reply' && !stale}
                  >
                    <Transcript
                      prompts={prompts}
                      detail={transcript}
                      submissionView={submissionView}
                      canInterrupt={
                        grant.mode === 'reply' && !stale && Boolean(transcript.interruptibleTurnId)
                      }
                      earlier={earlier}
                      toolBodyLoader={toolBodyLoader}
                      client={client}
                      jump={jump?.sessionId === grant.sessionId ? jump : undefined}
                      onJump={jumpTo}
                    />
                  </SessionCards>
                  {grant.mode === 'reply' ? (
                    <Composer
                      id={grant.sessionId}
                      editorMarkdown={editorMarkdown}
                      detail={transcript}
                      photosInThread={submissionView.photosInThread}
                      canReview={false}
                      stale={stale}
                      offline={false}
                      connectionDisconnected={disconnected}
                      operationOptions={lifecycle.operationOptions}
                      client={client}
                    />
                  ) : (
                    <div className="composer">
                      <div className="reading">
                        <PlanDock
                          sessionId={grant.sessionId}
                          messages={transcript.messages}
                          latestPlan={transcript.latestPlan}
                          turns={transcript.turns}
                          active={transcript.session.activity.state === 'running'}
                        />
                        <RunningBar
                          activity={transcript.session.activity}
                          turns={transcript.turns}
                          locale={isEn ? 'en' : 'zh'}
                        />
                        <div className="readonly" data-testid="read-only">
                          <strong>仅可查看</strong>
                          <span>此会话为密码保护的只读分享，无法发送消息或访问其他会话。</span>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </SubmissionHandoff>
          ) : (
            <div className="standby" role="status">
              {detail.isPending ? '正在读取分享会话…' : '暂时无法加载该分享会话。'}
            </div>
          )}
        </main>
      </div>
    </PierKeysContext.Provider>
  );
}

export function SharedSessionPage({ shareId }: { shareId: string }) {
  const { theme, toggle: toggleTheme } = useTheme();
  const editorMarkdown = useEditorMarkdown();
  const [grant, setGrant] = useState<StoredShareAccess | undefined>(() =>
    readShareSession(shareId),
  );
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setGrant(readShareSession(shareId));
    setNotice('');
  }, [shareId]);

  const connection = useMemo(() => {
    if (!grant) return null;
    return {
      client: new PierClient({ token: grant.token }),
      queries: new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: 1500 },
          mutations: { retry: false, networkMode: 'always' },
        },
      }),
    };
  }, [grant]);

  if (!grant || !connection) {
    return (
      <ShareGate
        shareId={shareId}
        notice={notice}
        onUnlocked={(result) => {
          storeShareSession(shareId, result);
          setNotice('');
          setGrant(result);
        }}
      />
    );
  }

  return (
    <QueryClientProvider key={grant.token} client={connection.queries}>
      <UserBubbleMarkdown.Provider value={editorMarkdown.enabled}>
        <SharedSessionReader
          shareId={shareId}
          grant={grant}
          client={connection.client}
          queries={connection.queries}
          theme={theme}
          editorMarkdown={editorMarkdown.enabled}
          onToggleTheme={toggleTheme}
          onRevoked={() => {
            clearShareSession(shareId);
            setGrant(undefined);
            setNotice('分享链接已失效或密码已更改，请重新输入密码。');
          }}
          onSignOut={() => {
            clearShareSession(shareId);
            setGrant(undefined);
            setNotice('');
          }}
        />
      </UserBubbleMarkdown.Provider>
    </QueryClientProvider>
  );
}
