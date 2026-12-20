import type { QuotaView } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { quotaRefreshReason } from './QuotaWindowDetails.tsx';
import { RefreshIcon } from './icons.tsx';

/**
 * Compact icon refresh control for quota cards. The visual glyph is small but
 * the hit area expands to 44px on touch widths. Disabled states keep the
 * source-owned reason in the accessible name and tooltip.
 */
export function QuotaRefreshIconButton({
  view,
  now,
  pending,
  allowed = true,
  locale = 'zh',
  onRefresh,
}: {
  view: QuotaView;
  now: number;
  pending: boolean;
  allowed?: boolean;
  locale?: UsageLocale;
  onRefresh(): void;
}) {
  const reason = quotaRefreshReason(view, allowed, now, locale);
  const inactive = Boolean(view.capabilities && view.capabilities.active !== 'supported');
  const cooling = Boolean(view.nextRefreshAt && Date.parse(view.nextRefreshAt) > now);
  const disabled = pending || !allowed || inactive || cooling || view.connectivity === 'offline';
  const label =
    locale === 'en'
      ? `Refresh quota${reason ? `: ${reason}` : ''}`
      : `手动刷新额度${reason ? `：${reason}` : ''}`;
  return (
    <button
      type="button"
      className={`pier-q-refresh${pending ? ' is-pending' : ''}`}
      data-testid="quota-card-refresh"
      disabled={disabled}
      title={label}
      aria-label={label}
      onClick={onRefresh}
    >
      <RefreshIcon size={16} className={pending ? 'pier-q-refresh-icon is-spinning' : undefined} />
    </button>
  );
}
