import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { resolveQuotaClient } from './quota-client.ts';
import { quotaTargetKey, type QuotaSessionResponse } from '../quota-model.ts';
import { type UsageClientLike, type UsageLocale, type UsageTheme } from './format.ts';
import {
  formatSessionQuotaBadge,
  quotaBottleneck,
  quotaChannelLabel,
  quotaFailureLabel,
  quotaUnavailableLabel,
  relevantQuotaWindows,
} from './quota-format.ts';
import { formatUpdatedAgo } from './quota-display.ts';
import { QuotaExtraUsage, QuotaRefreshButton, QuotaWindowDetails } from './QuotaWindowDetails.tsx';
import { useQuotaClock, useQuotaSnapshot } from './useQuotaSnapshot.ts';

export interface PierSessionQuotaBadgeProps {
  client?: UsageClientLike;
  hubOrigin?: string;
  token?: string;
  fetch?: typeof fetch;
  sessionId: string;
  locale?: UsageLocale;
  theme?: UsageTheme;
  refreshKey?: string | number;
  className?: string;
}
/** Shared Web/RFC-7 badge. The native Popover API owns Escape, light dismiss and focus restore. */
export function PierSessionQuotaBadge({
  client,
  hubOrigin,
  token,
  fetch: transport,
  sessionId,
  locale = 'zh',
  theme,
  refreshKey,
  className,
}: PierSessionQuotaBadgeProps) {
  const api = useMemo(
    () => resolveQuotaClient({ client, hubOrigin, token, fetch: transport }),
    [client, hubOrigin, token, transport],
  );
  const { data, error, replace } = useQuotaSnapshot<QuotaSessionResponse>(
    (signal) => api.session(sessionId, signal),
    `session:${sessionId}`,
    api,
    refreshKey,
  );
  const refreshController = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setPending(false);
    setRefreshError(undefined);
    return () => {
      refreshController.current?.abort();
      refreshController.current = undefined;
    };
  }, [sessionId, api]);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [refreshError, setRefreshError] = useState<string>();
  const now = useQuotaClock(Boolean(data));
  const popoverId = useId();
  const en = locale === 'en';
  const target =
    data &&
    (data.attribution.channel === 'provider' ||
      (data.attribution.channel === 'native' && data.attribution.nativeMode === 'subscription'))
      ? data.attribution.quotaTarget
      : undefined;
  const view =
    data?.quotaVisibility === 'visible' &&
    target &&
    data.view &&
    quotaTargetKey(target) === quotaTargetKey(data.view.target)
      ? data.view
      : undefined;
  const snapshot = view?.current.kind === 'available' ? view.current.snapshot : view?.lastSnapshot;
  // Wait for the first session response before rendering so switching sessions
  // never flashes "通道待确认". Runtimes without provenance or quota support stay
  // silent, while conflicts, source-unavailable, and fetch errors remain visible.
  if (!data && !error) return null;
  if (
    data &&
    data.attribution.channel === 'unknown' &&
    data.attribution.reason === 'missing-provenance' &&
    data.quotaVisibility === 'unavailable' &&
    !snapshot &&
    !error &&
    !refreshError
  ) {
    return null;
  }
  const windows = snapshot ? relevantQuotaWindows(snapshot, data?.attribution.model?.id) : [];
  const bottleneck = quotaBottleneck(windows);
  const label = quotaChannelLabel(data?.attribution, locale);
  const badge = formatSessionQuotaBadge({
    attribution: data?.attribution,
    view,
    snapshot,
    windows,
    bottleneck,
    now,
    locale,
    error,
    refreshError,
  });
  const showIndicator =
    badge.hasError || badge.isExhausted || badge.isStaleCache || badge.isPartial;
  async function refresh() {
    if (pending || refreshController.current) return;
    setPending(true);
    setRefreshError(undefined);
    const controller = new AbortController();
    refreshController.current = controller;
    try {
      const result = await api.refreshSession(sessionId, controller.signal);
      replace(result);
    } catch (failure: unknown) {
      if (!controller.signal.aborted && refreshController.current === controller)
        setRefreshError(
          failure instanceof Error ? failure.message : en ? 'Refresh failed' : '额度刷新失败',
        );
    } finally {
      if (refreshController.current === controller) {
        refreshController.current = undefined;
        setPending(false);
      }
    }
  }
  return (
    <span
      className={`pier-quota-root pier-session-quota${className ? ` ${className}` : ''}`}
      data-pier-theme={theme}
    >
      <button
        type="button"
        className="pier-quota-badge"
        data-testid="pier-session-quota-badge"
        data-freshness={badge.isStaleCache ? 'stale' : undefined}
        data-coverage={badge.isPartial ? 'partial' : undefined}
        data-state={badge.hasError ? 'error' : badge.isExhausted ? 'exhausted' : undefined}
        title={badge.fullSummary || undefined}
        aria-label={badge.fullSummary || undefined}
        popoverTarget={popoverId}
        aria-expanded={open}
        aria-controls={popoverId}
      >
        {showIndicator && <span className="pier-quota-dot" aria-hidden="true" />}
        <span className="pier-quota-badge-text">{badge.compactText}</span>
      </button>
      <div
        id={popoverId}
        popover="auto"
        className="pier-quota-root pier-quota-popover"
        data-pier-theme={theme}
        onToggle={(event) => setOpen(event.newState === 'open')}
      >
        <h3>{label}</h3>
        {error && <p role="alert">{error}</p>}
        {refreshError && <p role="alert">{refreshError}</p>}
        {badge.staleNotice && (
          <p className="pier-quota-notice" data-tone="stale" data-testid="pier-quota-stale-notice">
            {badge.staleNotice}
            {snapshot?.observedAt ? ` · ${formatUpdatedAgo(snapshot.observedAt, now, locale)}` : ''}
          </p>
        )}
        {badge.partialNotice && (
          <p
            className="pier-quota-notice"
            data-tone="partial"
            data-testid="pier-quota-partial-notice"
          >
            {badge.partialNotice}
          </p>
        )}
        {data?.attribution.model && (
          <p>
            {data.attribution.model.basis === 'last-response'
              ? en
                ? 'Last response model'
                : '上次模型'
              : data.attribution.model.basis === 'running'
                ? en
                  ? 'Running model'
                  : '运行中模型'
                : en
                  ? 'Selected model'
                  : '选定模型'}
            : {data.attribution.model.id}
          </p>
        )}
        {data?.quotaVisibility === 'hidden' && (
          <p>{en ? 'Account quota hidden' : '账户额度已隐藏'}</p>
        )}
        {data?.quotaVisibility === 'unavailable' && (
          <p>{en ? 'No verified account quota' : '未关联可验证的账户额度'}</p>
        )}
        {snapshot?.plan && (
          <p>
            {en ? 'Plan' : '套餐'}: {snapshot.plan.label ?? snapshot.plan.id}
          </p>
        )}
        {snapshot && windows.length === 0 && (
          <p>{en ? 'Model quota match unknown' : '模型额度未知，选择模型或查看账户窗口'}</p>
        )}
        {view?.current.kind === 'failed' && (
          <p role="alert">{quotaFailureLabel(view.current.code, locale)}</p>
        )}
        {view?.current.kind === 'unavailable' && (
          <p>{quotaUnavailableLabel(view.current.reason, locale)}</p>
        )}
        {snapshot && <QuotaWindowDetails windows={snapshot.windows} now={now} locale={locale} />}
        {snapshot?.extraUsage && (
          <QuotaExtraUsage usage={snapshot.extraUsage} locale={locale} now={now} />
        )}
        {view && (
          <QuotaRefreshButton
            view={view}
            now={now}
            pending={pending}
            allowed={data?.canRefresh ?? false}
            locale={locale}
            onRefresh={() => {
              void refresh();
            }}
          />
        )}
        <button
          type="button"
          popoverTarget={popoverId}
          popoverTargetAction="hide"
          className="pier-quota-refresh"
        >
          {en ? 'Close' : '关闭'}
        </button>
      </div>
    </span>
  );
}
