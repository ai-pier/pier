import { useEffect, useMemo, useState } from 'react';
import type { UsageSessionResponse } from '../model.ts';
import {
  formatExactNumber,
  formatPercent,
  formatTokens,
  resolveUsageClient,
  type UsageClientLike,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';

export interface PierUsageBadgeProps {
  client?: UsageClientLike;
  hubOrigin?: string;
  token?: string;
  fetch?: typeof fetch;
  sessionId: string;
  locale?: UsageLocale;
  theme?: UsageTheme;
  'data-pier-theme'?: UsageTheme;
  refreshKey?: number | string;
  className?: string;
  onClick?: () => void;
}

export function PierUsageBadge({
  client,
  hubOrigin,
  token,
  fetch: customFetch,
  sessionId,
  locale = 'zh',
  theme,
  'data-pier-theme': dataTheme,
  refreshKey,
  className,
  onClick,
}: PierUsageBadgeProps) {
  const isEn = locale === 'en';
  const api = useMemo(
    () => resolveUsageClient({ client, hubOrigin, token, fetch: customFetch }),
    [client, hubOrigin, token, customFetch],
  );
  const [data, setData] = useState<UsageSessionResponse | null>(null);

  useEffect(() => {
    if (!sessionId) {
      setData(null);
      return;
    }
    const controller = new AbortController();
    void api
      .session(sessionId, { includeSubagents: true, limit: 1, signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setData(res);
      })
      .catch(() => {
        if (!controller.signal.aborted) setData(null);
      });
    return () => controller.abort();
  }, [api, sessionId, refreshKey]);

  const total = data?.totals.totalTokens ?? 0;
  if (!data) return null;

  const hitLabel = isEn ? 'cache' : '缓存';
  const tooltip =
    total > 0
      ? isEn
        ? `Total ${formatExactNumber(total)} tokens · Cache hit ${formatPercent(data.totals.cacheHitRate)} · ${data.totals.callCount} calls`
        : `总计 ${formatExactNumber(total)} tokens · 缓存命中 ${formatPercent(data.totals.cacheHitRate)} · ${data.totals.callCount} 次调用`
      : isEn
        ? 'Open session token usage'
        : '查看会话 Token 用量';

  return (
    <button
      type="button"
      className={`pier-usage-badge${className ? ` ${className}` : ''}`}
      data-pier-ui={theme || dataTheme ? '' : undefined}
      data-pier-theme={theme ?? dataTheme}
      data-testid="pier-usage-badge"
      title={tooltip}
      aria-label={tooltip}
      onClick={onClick}
    >
      {total > 0 ? (
        <>
          <span>{formatTokens(total)}</span>
          <span className="pier-usage-badge-sep" aria-hidden="true">
            ·
          </span>
          <span className="pier-usage-badge-hit">{`${formatPercent(data.totals.cacheHitRate)} ${hitLabel}`}</span>
        </>
      ) : (
        <span>{isEn ? 'Usage' : '用量'}</span>
      )}
    </button>
  );
}
