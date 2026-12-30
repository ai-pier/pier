import type { QuotaView } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { quotaChannelName } from './quota-display.ts';
import { resolveQuotaPresentation } from './quota-presentation.ts';
import { QuotaDiagnostics } from './QuotaDiagnostics.tsx';
import { QuotaRefreshIconButton } from './QuotaRefreshIconButton.tsx';
import { QuotaWindowRows } from './QuotaWindowRows.tsx';

export function PierQuotaCard({
  view,
  refreshTarget,
  sharedMembers,
  titleOverride,
  sharedBadge,
  locale = 'zh',
  now,
  pending,
  canRefresh = false,
  onRefresh,
}: {
  view: QuotaView;
  refreshTarget?: QuotaView;
  sharedMembers?: readonly QuotaView[];
  titleOverride?: string;
  sharedBadge?: string;
  locale?: UsageLocale;
  now: number;
  pending: boolean;
  canRefresh?: boolean;
  onRefresh(): void;
}) {
  const en = locale === 'en';
  const presentation = resolveQuotaPresentation(view, now, locale);
  const name = titleOverride ?? quotaChannelName(view);
  const members = sharedMembers && sharedMembers.length > 0 ? sharedMembers : [view];
  const actionTarget = refreshTarget ?? view;

  return (
    <article
      className={`pier-quota-card pier-q-card pier-qm-card${presentation.kind === 'current' && presentation.freshness === 'stale' ? ' is-stale' : ''}`}
      data-testid="pier-quota-card"
      data-state={view.current.kind}
      data-presentation={presentation.kind}
      data-freshness={view.freshness}
    >
      <header className="pier-qm-card-head">
        <div className="pier-qm-titlewrap">
          <strong className="pier-qm-name pier-q-name" title={name}>
            {name}
          </strong>
          {sharedBadge && (
            <span className="pier-q-shared" data-testid="quota-shared-badge" title={sharedBadge}>
              {sharedBadge}
            </span>
          )}
          {presentation.kind === 'current' && presentation.planLabel && (
            <span className="pier-q-plan" data-testid="quota-plan-badge">
              {presentation.planLabel}
            </span>
          )}
        </div>

        <div className="pier-qm-head-actions">
          {presentation.kind === 'current' && (
            <span
              className={`pier-qm-updated${presentation.freshness === 'stale' ? ' is-stale' : ''}`}
              data-testid="quota-card-updated"
              title={presentation.status.label}
            >
              {presentation.freshness === 'stale'
                ? en
                  ? `Older · ${presentation.updatedLabel}`
                  : `较旧 · ${presentation.updatedLabel}`
                : presentation.updatedLabel}
            </span>
          )}
          <QuotaRefreshIconButton
            view={actionTarget}
            now={now}
            pending={pending}
            allowed={canRefresh}
            locale={locale}
            compact
            onRefresh={onRefresh}
          />
          <QuotaDiagnostics
            view={view}
            presentation={presentation}
            members={members}
            locale={locale}
            now={now}
          />
        </div>
      </header>

      {presentation.kind === 'current' ? (
        <>
          {presentation.snapshot.windows.length > 0 && (
            <QuotaWindowRows windows={presentation.snapshot.windows} locale={locale} now={now} />
          )}
          {presentation.extraSummary && (
            <p
              className={`pier-qm-extra${presentation.extraSummary.depleted ? ' is-depleted' : ''}`}
              data-testid="quota-extra-summary"
            >
              {presentation.extraSummary.label}
            </p>
          )}
        </>
      ) : (
        <p
          className="pier-quota-state"
          data-tone={
            presentation.status.tone === 'err'
              ? 'err'
              : presentation.status.tone === 'neutral'
                ? 'neutral'
                : 'warn'
          }
          data-reason={view.current.kind === 'unavailable' ? view.current.reason : undefined}
          role={presentation.status.tone === 'err' ? 'alert' : undefined}
          title={presentation.status.label}
        >
          <span className="pier-q-state-text">{presentation.status.label}</span>
        </p>
      )}
    </article>
  );
}
