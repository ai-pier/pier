import { useState } from 'react';
import type { QuotaView } from '@ai-pier/core';
import { quotaTargetKey } from '../quota-model.ts';
import type { UsageLocale } from './format.ts';
import { quotaChannelName, quotaStatusView } from './quota-display.ts';
import { QuotaRefreshIconButton } from './QuotaRefreshIconButton.tsx';
import { ChevronIcon } from './icons.tsx';

/**
 * Compact disclosure for unsupported / non-subscription / passive-only
 * channels. Lazily mounts row DOM only when expanded so large channel lists
 * (e.g. 32 channels) add zero layout cost on initial load.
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
  const [open, setOpen] = useState(false);
  const en = locale === 'en';
  if (views.length === 0) return null;
  return (
    <details
      className="pier-q-other"
      data-testid="quota-other-section"
      data-presentation="quiet"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="pier-q-other-summary" data-testid="quota-other-toggle">
        <ChevronIcon size={13} className="pier-q-other-chevron" />
        <span>
          {en
            ? `Other channels (quota unavailable · ${views.length})`
            : `其他通道（暂不提供额度 · ${views.length}）`}
        </span>
      </summary>
      {open && (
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
                  compact
                  onRefresh={() => onRefresh(view)}
                />
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
