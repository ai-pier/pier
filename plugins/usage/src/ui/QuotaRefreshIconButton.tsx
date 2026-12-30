import type { QuotaView } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { quotaRefreshReason } from './QuotaWindowDetails.tsx';
import { RefreshIcon } from './icons.tsx';

/**
 * Single unified refresh action for quota rows, attention chips, and quiet
 * channel rows. Always evaluates authorization, capability, cooldown, and
 * connectivity against the actual `refreshTarget` view passed in.
 */
export function QuotaRefreshIconButton({
  view,
  now,
  pending,
  allowed = true,
  locale = 'zh',
  compact = false,
  onRefresh,
}: {
  view: QuotaView;
  now: number;
  pending: boolean;
  allowed?: boolean;
  locale?: UsageLocale;
  compact?: boolean;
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
      className={`pier-q-refresh${compact ? ' is-compact' : ''}${pending ? ' is-pending' : ''}`}
      data-testid="quota-card-refresh"
      disabled={disabled}
      title={label}
      aria-label={label}
      onClick={onRefresh}
    >
      <RefreshIcon size={14} className={pending ? 'pier-q-refresh-icon is-spinning' : undefined} />
    </button>
  );
}
