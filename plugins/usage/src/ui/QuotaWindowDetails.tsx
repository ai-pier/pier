import type { QuotaView, QuotaWindow, RuntimeQuotaSnapshot } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { quotaCountdown, quotaExactTime, quotaMetricLabel } from './quota-format.ts';

export function QuotaWindowDetails({
  windows,
  locale = 'zh',
  now,
}: {
  windows: readonly QuotaWindow[];
  locale?: UsageLocale;
  now: number;
}) {
  const en = locale === 'en';
  return (
    <ul className="pier-quota-windows">
      {windows.map((window) => {
        const isDisabled = window.state === 'disabled';
        return (
          <li key={window.id} data-window-state={window.state ?? undefined}>
            <div className="pier-quota-row">
              <strong>{window.label}</strong>
              {isDisabled ? (
                <span className="pier-qw-state is-disabled">{en ? 'Disabled' : '暂不生效'}</span>
              ) : (
                <span>{quotaMetricLabel(window.metric, locale)}</span>
              )}
            </div>
            {window.metric.kind === 'percent' && !isDisabled && (
              <div
                role="progressbar"
                aria-label={window.label}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={window.metric.remainingPercent}
                aria-valuetext={quotaMetricLabel(window.metric, locale)}
                className="pier-quota-progress"
                data-tone={
                  window.state === 'exhausted'
                    ? 'critical'
                    : window.metric.remainingPercent > 30
                      ? 'good'
                      : window.metric.remainingPercent >= 10
                        ? 'warning'
                        : 'critical'
                }
              >
                <span style={{ width: `${window.metric.remainingPercent}%` }} />
              </div>
            )}
            <p>
              {window.state ? `${en ? 'Status' : '状态'}: ${window.state} · ` : ''}
              {isDisabled && !window.resetsAt
                ? en
                  ? 'Inactive'
                  : '当前未启用'
                : quotaCountdown(window.resetsAt, now, locale)}
              {window.windowSeconds
                ? ` · ${window.windowSeconds / 3600}h ${en ? 'window' : '窗'}`
                : ''}
            </p>
            {window.resetsAt && (
              <p>
                <time dateTime={window.resetsAt} title={window.resetsAt}>
                  {quotaExactTime(window.resetsAt, locale)}
                </time>
                <br />
                <small>UTC: {window.resetsAt}</small>
              </p>
            )}
            <small>
              {en ? 'Observed' : '最后观测'}:{' '}
              <time dateTime={window.observedAt}>{quotaExactTime(window.observedAt, locale)}</time>{' '}
              · {window.source}
              {now - Date.parse(window.observedAt) >= 60000
                ? ` · ${en ? 'cached' : '缓存数据'}`
                : ''}
            </small>
          </li>
        );
      })}
    </ul>
  );
}
/**
 * Single source of truth for why a quota refresh cannot run right now. An
 * empty string means the action is available. Capability is the primary fact:
 * an unsupported/experimental runtime cannot refresh, so its neutral reason
 * wins over authorization/cooldown/offline state.
 */
export function quotaRefreshReason(
  view: QuotaView | undefined,
  allowed: boolean,
  now: number,
  locale: UsageLocale,
): string {
  const en = locale === 'en';
  const cooling = Boolean(view?.nextRefreshAt && Date.parse(view.nextRefreshAt) > now);
  const inactive = Boolean(view?.capabilities && view.capabilities.active !== 'supported');
  if (inactive)
    return view?.capabilities?.active === 'experimental'
      ? en
        ? 'Experimental quota reads are not enabled'
        : '实验额度查询未启用'
      : en
        ? 'Active quota reads are unsupported'
        : '不支持主动额度查询';
  if (!allowed) return en ? 'Refresh not authorized' : '无刷新权限';
  if (view?.connectivity === 'offline') return en ? 'Device offline' : '设备离线';
  if (cooling) return quotaCountdown(view?.nextRefreshAt, now, locale);
  return '';
}

export function QuotaRefreshButton({
  view,
  now,
  pending,
  allowed = true,
  locale = 'zh',
  onRefresh,
}: {
  view?: QuotaView;
  now: number;
  pending: boolean;
  allowed?: boolean;
  locale?: UsageLocale;
  onRefresh(): void;
}) {
  const reason = quotaRefreshReason(view, allowed, now, locale);
  const inactive = Boolean(view?.capabilities && view.capabilities.active !== 'supported');
  const cooling = Boolean(view?.nextRefreshAt && Date.parse(view.nextRefreshAt) > now);
  return (
    <button
      type="button"
      className="pier-quota-refresh"
      disabled={pending || !allowed || inactive || cooling || view?.connectivity === 'offline'}
      title={reason}
      aria-label={`${locale === 'en' ? 'Refresh quota' : '手动刷新额度'}${reason ? `: ${reason}` : ''}`}
      onClick={onRefresh}
    >
      {inactive
        ? reason
        : pending
          ? locale === 'en'
            ? 'Reading…'
            : '观测中…'
          : cooling
            ? reason
            : locale === 'en'
              ? 'Refresh quota'
              : '手动刷新额度'}
    </button>
  );
}

export function QuotaExtraUsage({
  usage,
  locale = 'zh',
  now,
}: {
  usage: NonNullable<RuntimeQuotaSnapshot['extraUsage']>;
  locale?: UsageLocale;
  now: number;
}) {
  const en = locale === 'en';
  return (
    <section className="pier-quota-extra">
      <h4>{en ? 'Extra usage' : '额外用量'}</h4>
      <p>
        {usage.enabled === undefined
          ? en
            ? 'Availability unknown'
            : '可用状态未知'
          : usage.enabled
            ? en
              ? 'Enabled'
              : '已启用'
            : en
              ? 'Disabled'
              : '未启用'}
        {usage.metric ? ` · ${quotaMetricLabel(usage.metric, locale)}` : ''}
      </p>
      {usage.resetsAt && (
        <p>
          {quotaCountdown(usage.resetsAt, now, locale)} ·{' '}
          <time dateTime={usage.resetsAt} title={usage.resetsAt}>
            {quotaExactTime(usage.resetsAt, locale)}
          </time>
        </p>
      )}
    </section>
  );
}
