import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient, WebSessionAuthMethod } from '@ai-pier/sdk';
import { logoutWebSession } from './auth-session.ts';
import { problem, readToken } from './environment.ts';
import { useLocale } from './i18n.tsx';

function authMethodLabel(
  method: WebSessionAuthMethod,
  pick: (zh: string, en: string) => string,
): string {
  switch (method) {
    case 'invite':
      return pick('授权链接', 'Invite link');
    case 'password':
      return pick('工作区密码', 'Password');
    case 'local_approval':
      return pick('本机确认', 'Local approval');
    case 'migrated':
      return pick('自动迁移', 'Migrated');
  }
}

function formatShortTime(iso: string, locale: 'zh' | 'en'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return date.toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch (error) {
    console.debug('[ai-pier] time format fallback:', error);
    return iso;
  }
}

export function WebSessionsSection({
  client,
  onLoggedOut,
}: {
  client: PierClient;
  onLoggedOut?: () => void;
}) {
  const { locale, pick } = useLocale();
  const cache = useQueryClient();
  const sessionsQuery = useQuery({
    queryKey: ['web-sessions'],
    queryFn: ({ signal }) => client.listWebSessions({ signal }),
    retry: false,
  });
  const revokeMutation = useMutation({
    mutationFn: (sessionId: string) => client.revokeWebSession(sessionId),
    onSuccess: () => void cache.invalidateQueries({ queryKey: ['web-sessions'] }),
  });
  const logoutMutation = useMutation({
    mutationFn: async () => {
      await logoutWebSession(readToken());
    },
    onSuccess: () => {
      onLoggedOut?.();
    },
  });

  const sessions = sessionsQuery.data?.sessions ?? [];
  const error = sessionsQuery.error || revokeMutation.error || logoutMutation.error;

  return (
    <section className="device-password" data-testid="web-sessions-section">
      <h3>{pick('已登录浏览器与 PWA 会话', 'Signed-in browsers & PWAs')}</h3>
      <p>
        {pick(
          '登录态由 HttpOnly 持久凭证维护，支持关闭重开免密续期与单设备下线。',
          'Sessions stay signed in across PWA restarts via HttpOnly refresh cookies and can be revoked individually.',
        )}
      </p>
      {error && (
        <p role="alert" className="problem">
          {problem(error, locale)}
        </p>
      )}
      {onLoggedOut && (
        <div className="device-invite-actions">
          <button
            type="button"
            data-testid="logout-current-session"
            disabled={logoutMutation.isPending}
            onClick={() => logoutMutation.mutate()}
          >
            {logoutMutation.isPending
              ? pick('正在退出…', 'Signing out…')
              : pick('退出当前登录', 'Sign out')}
          </button>
        </div>
      )}
      {sessions.length > 0 && (
        <ul>
          {sessions.map((item) => (
            <li key={item.id} data-testid={`web-session-row-${item.id}`}>
              <span>
                <strong>{item.deviceLabel}</strong> · {authMethodLabel(item.authMethod, pick)}
                {item.current && ` · ${pick('当前会话', 'Current')}`} ·{' '}
                {pick('最近活跃', 'Last active')} {formatShortTime(item.lastUsedAt, locale)}
              </span>{' '}
              <button
                type="button"
                disabled={revokeMutation.isPending || logoutMutation.isPending}
                onClick={() => {
                  if (item.current && onLoggedOut) {
                    logoutMutation.mutate();
                  } else {
                    revokeMutation.mutate(item.id);
                  }
                }}
              >
                {item.current ? pick('退出', 'Sign out') : pick('下线', 'Revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
