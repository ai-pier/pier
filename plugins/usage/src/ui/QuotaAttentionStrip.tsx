import { useState } from 'react';
import type { QuotaView } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import type { QuotaCardGroup } from './quota-display.ts';
import { sharedGroupTitle } from './quota-display.ts';
import type { QuotaPresentation } from './quota-presentation.ts';
import { QuotaDiagnostics } from './QuotaDiagnostics.tsx';
import { QuotaRefreshIconButton } from './QuotaRefreshIconButton.tsx';

export interface AttentionGroupItem {
  group: QuotaCardGroup;
  presentation: Extract<QuotaPresentation, { kind: 'attention' }>;
  refreshTarget: QuotaView;
  canRefresh: boolean;
  pending: boolean;
}

export interface QuotaAttentionStripProps {
  items: readonly AttentionGroupItem[];
  locale: UsageLocale;
  now: number;
  onRefresh(view: QuotaView): void;
}

const DEFAULT_VISIBLE_CHIPS = 3;

export function QuotaAttentionStrip({ items, locale, now, onRefresh }: QuotaAttentionStripProps) {
  const [expanded, setExpanded] = useState(false);
  const en = locale === 'en';
  if (items.length === 0) return null;

  const shown = expanded ? items : items.slice(0, DEFAULT_VISIBLE_CHIPS);
  const hiddenCount = Math.max(0, items.length - shown.length);

  return (
    <div
      className="pier-qm-attention-strip"
      data-testid="quota-attention-strip"
      aria-label={en ? 'Pending quota items' : '待处理额度项'}
    >
      <span className="pier-qm-attention-heading">{en ? 'Pending' : '待确认'}</span>
      <div className="pier-qm-attention-list">
        {shown.map(({ group, presentation, refreshTarget, canRefresh, pending }) => {
          const title = sharedGroupTitle(group);
          const isError = presentation.status.tone === 'err';
          return (
            <div
              key={group.key}
              className={`pier-qm-attention-chip${isError ? ' is-err' : ' is-warn'}`}
              data-testid="quota-attention-item"
              data-presentation="attention"
              data-state={group.primary.current.kind}
              title={presentation.status.label}
            >
              <i
                className={`pier-qm-attention-dot${isError ? ' is-err' : ' is-warn'}`}
                aria-hidden="true"
              />
              <span className="pier-qm-attention-name">{title}</span>
              <span className="pier-qm-attention-status" role={isError ? 'alert' : undefined}>
                {presentation.shortLabel}
              </span>
              <QuotaRefreshIconButton
                view={refreshTarget}
                now={now}
                pending={pending}
                allowed={canRefresh}
                locale={locale}
                compact
                onRefresh={() => onRefresh(refreshTarget)}
              />
              <QuotaDiagnostics
                view={group.primary}
                presentation={presentation}
                members={group.members}
                locale={locale}
                now={now}
              />
            </div>
          );
        })}
        {hiddenCount > 0 && (
          <button
            type="button"
            className="pier-qm-attention-more"
            onClick={() => setExpanded(true)}
          >
            +{hiddenCount}
          </button>
        )}
        {expanded && items.length > DEFAULT_VISIBLE_CHIPS && (
          <button
            type="button"
            className="pier-qm-attention-more"
            onClick={() => setExpanded(false)}
          >
            {en ? 'Less' : '收起'}
          </button>
        )}
      </div>
    </div>
  );
}
