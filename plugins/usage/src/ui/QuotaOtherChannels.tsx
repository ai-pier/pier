import type { QuotaView } from '@ai-pier/core';
import { quotaTargetKey } from '../quota-model.ts';
import type { UsageLocale } from './format.ts';
import { quotaChannelName, quotaStatusView } from './quota-display.ts';
import { QuotaRefreshIconButton } from './QuotaRefreshIconButton.tsx';
import { ChevronIcon } from './icons.tsx';

/**
 * Stable capability gaps and never-read channels live behind one compact
 * disclosure so they cannot crowd the actionable quota grid. Every row keeps
 * its neutral explanation and its own refresh action (disabled when the
 * capability fact forbids it) — no functionality is removed.
 */
export function QuotaOtherChannels({
  views,
  now,
  pending,
  refreshable,
  locale = 'zh',
  onRefresh,
}: {
  views: readonly QuotaView[];
  now: number;
  pending: ReadonlySet<string>;
  refreshable: ReadonlySet<string>;
  locale?: UsageLocale;
  onRefresh(view: QuotaView): void;
}) {
  const en = locale === 'en';
  if (views.length === 0) return null;
  return (
    <details className="pier-q-other" data-testid="quota-other-section">
      <summary className="pier-q-other-summary" data-testid="quota-other-toggle">
        <ChevronIcon size={14} className="pier-q-other-chevron" />
        <span>
          {en
            ? `Other channels (quota unavailable · ${views.length})`
            : `其他通道（暂不提供额度 · ${views.length}）`}
        </span>
      </summary>
      <ul className="pier-q-other-list" data-testid="quota-other-list">
        {views.map((view) => {
          const key = quotaTargetKey(view.target);
          const status = quotaStatusView(view, now, locale);
          return (
            <li key={key} className="pier-q-other-row" data-testid="quota-other-row">
              <span className="pier-q-other-name" title={quotaChannelName(view)}>
                {quotaChannelName(view)}
              </span>
              <span className="pier-q-other-note">{status?.label}</span>
              <QuotaRefreshIconButton
                view={view}
                now={now}
                pending={pending.has(key)}
                allowed={refreshable.has(key)}
                locale={locale}
                onRefresh={() => onRefresh(view)}
              />
            </li>
          );
        })}
      </ul>
    </details>
  );
}
