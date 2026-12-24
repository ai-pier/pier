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

  const health = data.health;
  const showHealthDot =
    health !== undefined && (health.level === 'warn' || health.level === 'retire');
  const healthHint =
    health?.level === 'retire'
      ? isEn
        ? 'Heavy session — consider starting a fresh session to save cold-start cost and prevent drift'
        : '会话较重，建议新开会话或换新主控接棒以节省冷启成本并防退化'
      : health?.level === 'warn'
        ? isEn
          ? 'Context is getting heavy — consider continuing in a fresh session after wrapping up'
          : '上下文较重，收口后建议换新会话接力'
        : '';

  const hitLabel = isEn ? 'cache' : '缓存';
  const baseTooltip =
    total > 0
      ? isEn
        ? `Total ${formatExactNumber(total)} tokens · Cache hit ${formatPercent(data.totals.cacheHitRate)} · ${data.totals.callCount} calls`
        : `总计 ${formatExactNumber(total)} tokens · 缓存命中 ${formatPercent(data.totals.cacheHitRate)} · ${data.totals.callCount} 次调用`
      : isEn
        ? 'Open session token usage'
        : '查看会话 Token 用量';
  const tooltip = healthHint ? `${baseTooltip} · ${healthHint}` : baseTooltip;

  return (
    <button
      type="button"
      className={`pier-usage-badge${className ? ` ${className}` : ''}`}
      data-pier-ui={theme || dataTheme ? '' : undefined}
      data-pier-theme={theme ?? dataTheme}
      data-health-level={health?.level}
      data-testid="pier-usage-badge"
      title={tooltip}
      aria-label={tooltip}
      onClick={onClick}
    >
      {showHealthDot && (
        <span
          className={`pier-usage-badge-health-dot is-${health.level}`}
          data-testid="pier-usage-badge-health-dot"
          aria-hidden="true"
        />
      )}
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
