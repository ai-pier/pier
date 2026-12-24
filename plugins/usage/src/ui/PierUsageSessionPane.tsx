import { useCallback, useEffect, useMemo, useState } from 'react';
import type { UsageSessionResponse, UsageSummaryResponse } from '../model.ts';
import { SessionHealthCard } from './SessionHealthCard.tsx';
import {
  detectBrowserTimezone,
  formatExactNumber,
  formatPercent,
  formatTokens,
  resolveUsageClient,
  seriesColor,
  type UsageClientLike,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';

export interface PierUsageSessionPaneProps {
  client?: UsageClientLike;
  sessionId?: string;
  locale?: UsageLocale;
  theme?: UsageTheme;
  /** Set to false when the surrounding tab already labels the pane. */
  showTitle?: boolean;
  onOpenDashboard?: () => void;
}

export function PierUsageSessionPane({
  client,
  sessionId,
  locale = 'zh',
  theme = 'light',
  showTitle = true,
  onOpenDashboard,
}: PierUsageSessionPaneProps) {
  const isEn = locale === 'en';
  const api = useMemo(() => resolveUsageClient({ client }), [client]);
  const tz = useMemo(() => detectBrowserTimezone(), []);
  const [sessionData, setSessionData] = useState<UsageSessionResponse | null>(null);
  const [weekData, setWeekData] = useState<UsageSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError('');
      try {
        const [sess, week] = await Promise.all([
          sessionId
            ? api
                .session(sessionId, { includeSubagents: true, limit: 20, signal })
                .catch(() => null)
            : Promise.resolve(null),
          api.summary({ range: '7d', groupBy: 'channel', tz, limit: 6 }, { signal }),
        ]);
        if (signal?.aborted) return;
        setSessionData(sess);
        setWeekData(week);
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [api, sessionId, tz],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const t = sessionData?.totals;

  return (
    <div
      className="pier-usage-root pier-usage-sidepane"
      data-usage-theme={theme}
      data-testid="pier-usage-sidepane"
    >
      <div className="pier-usage-sp-head">
        {showTitle && (
          <h3 className="pier-usage-sp-title">
            {isEn ? 'Session Token Usage' : '当前会话 Token 用量'}
          </h3>
        )}
        {sessionData?.deviceName && (
          <span className="pier-usage-pill">{sessionData.deviceName}</span>
        )}
        <div className="pier-usage-actions" style={{ marginInlineStart: 'auto' }}>
          <button
            type="button"
            className="pier-usage-btn"
            onClick={() => void load()}
            disabled={loading}
          >
            {isEn ? 'Refresh' : '刷新'}
          </button>
          {onOpenDashboard && (
            <button
              type="button"
              className="pier-usage-btn"
              onClick={onOpenDashboard}
              data-testid="usage-open-dashboard-btn"
            >
              {isEn ? 'Full Board' : '完整看板'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="pier-usage-error" role="alert">
          {error}
        </div>
      )}

      {sessionId && t && t.callCount > 0 ? (
        <>
          {sessionData.health && <SessionHealthCard health={sessionData.health} locale={locale} />}

          <div className="pier-usage-sp-grid">
            <div className="pier-usage-sp-stat">
              <span className="pier-usage-sp-stat-label">{isEn ? 'Total' : '总计'}</span>
              <span className="pier-usage-sp-stat-val">{formatTokens(t.totalTokens)}</span>
            </div>
            <div className="pier-usage-sp-stat">
              <span className="pier-usage-sp-stat-label">{isEn ? 'Cache Hit' : '缓存命中'}</span>
              <span className="pier-usage-sp-stat-val">{formatPercent(t.cacheHitRate)}</span>
            </div>
            <div className="pier-usage-sp-stat">
              <span className="pier-usage-sp-stat-label">
                {isEn ? 'Input / Output' : '输入 / 输出'}
              </span>
              <span className="pier-usage-sp-stat-val">
                {`${formatTokens(t.inputTokens)} / ${formatTokens(t.outputTokens)}`}
              </span>
            </div>
            <div className="pier-usage-sp-stat">
              <span className="pier-usage-sp-stat-label">
                {isEn ? 'Calls · Subagents' : '调用 · 子会话'}
              </span>
              <span className="pier-usage-sp-stat-val">
                {`${formatExactNumber(t.callCount)} · ${sessionData.subagentCount}`}
              </span>
            </div>
          </div>

          {sessionData.byChannel.length > 0 && (
            <div className="pier-usage-sp-section">
              <h4 className="pier-usage-sp-section-title">{isEn ? 'By Channel' : '分通道明细'}</h4>
              {sessionData.byChannel.map((ch, idx) => (
                <div key={ch.channelId} className="pier-usage-sp-row">
                  <span className="pier-usage-sp-row-name">
                    <i
                      className="pier-usage-dot"
                      style={{ background: seriesColor(idx, ch.channelId, theme) }}
                    />
                    <span>{ch.label}</span>
                  </span>
                  <span>
                    <strong>{formatTokens(ch.metrics.totalTokens)}</strong>{' '}
                    <span className="pier-usage-muted">
                      ({formatPercent(ch.metrics.cacheHitRate)})
                    </span>
                  </span>
                </div>
              ))}
            </div>
          )}

          {sessionData.byModel.length > 0 && (
            <div className="pier-usage-sp-section">
              <h4 className="pier-usage-sp-section-title">{isEn ? 'By Model' : '分模型明细'}</h4>
              {sessionData.byModel.map((m, idx) => (
                <div key={m.canonicalModel} className="pier-usage-sp-row">
                  <span className="pier-usage-sp-row-name">
                    <i
                      className="pier-usage-dot"
                      style={{ background: seriesColor(idx, m.canonicalModel, theme) }}
                    />
                    <span className="mono">{m.canonicalModel}</span>
                  </span>
                  <span>
                    <strong>{formatTokens(m.metrics.totalTokens)}</strong>
                  </span>
                </div>
              ))}
            </div>
          )}

          {sessionData.calls.length > 0 && (
            <div className="pier-usage-sp-section">
              <h4 className="pier-usage-sp-section-title">
                {isEn ? 'Recent Calls' : '最近调用轮次'}
              </h4>
              <div className="pier-usage-sp-calls">
                {sessionData.calls.slice(0, 12).map((c) => (
                  <div key={c.callKey} className="pier-usage-sp-call">
                    <div className="pier-usage-sp-call-left">
                      <span className="pier-usage-sp-call-model">{c.canonicalModel}</span>
                      <span className="pier-usage-sp-call-meta">
                        {`${c.channelId} · ${c.ts.slice(11, 19)}`}
                      </span>
                    </div>
                    <strong className="mono">{formatTokens(c.totalTokens)}</strong>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="pier-usage-sp-section">
          <div className="pier-usage-empty">
            {loading
              ? isEn
                ? 'Loading…'
                : '读取中…'
              : isEn
                ? 'No token telemetry recorded for this session yet.'
                : '该会话暂未记录到 Token 用量。'}
          </div>
        </div>
      )}

      {weekData && (
        <div className="pier-usage-sp-section" data-testid="usage-sidepane-7d">
          <h4 className="pier-usage-sp-section-title">
            {isEn ? 'Workspace · Last 7 Days' : '工作区近 7 天快览'}
          </h4>
          <div className="pier-usage-sp-row">
            <span>{isEn ? '7D Total' : '7 天总计'}</span>
            <strong>{formatTokens(weekData.totals.totalTokens)}</strong>
          </div>
          <div className="pier-usage-sp-row">
            <span>{isEn ? 'Cache Hit Rate' : '缓存命中率'}</span>
            <span>{formatPercent(weekData.totals.cacheHitRate)}</span>
          </div>
          {weekData.groups.slice(0, 4).map((g, idx) => (
            <div key={g.key} className="pier-usage-sp-row">
              <span className="pier-usage-sp-row-name">
                <i
                  className="pier-usage-dot"
                  style={{ background: seriesColor(idx, g.key, theme) }}
                />
                <span>{g.label}</span>
              </span>
              <span>{formatTokens(g.metrics.totalTokens)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
