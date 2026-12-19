import type { QuotaView } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { quotaResultLabel } from './quota-format.ts';
import { QuotaExtraUsage, QuotaRefreshButton, QuotaWindowDetails } from './QuotaWindowDetails.tsx';

export function PierQuotaCard({
  view,
  locale = 'zh',
  now,
  pending,
  canRefresh = false,
  onRefresh,
}: {
  view: QuotaView;
  locale?: UsageLocale;
  now: number;
  pending: boolean;
  canRefresh?: boolean;
  onRefresh(): void;
}) {
  const snapshot = view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
  const en = locale === 'en';
  const stateText = quotaResultLabel(view.current, locale);
  return (
    <article
      className="pier-quota-card"
      data-testid="pier-quota-card"
      data-state={view.current.kind}
    >
      <header>
        <strong>
          {snapshot?.label ??
            (view.target.owner.kind === 'runtime'
              ? view.target.owner.agent
              : view.target.owner.providerId)}
        </strong>
        <small
          className="pier-quota-scope-id"
          title={`${view.target.sourceBindingId} · ${view.target.quotaScopeId}`}
        >
          {en ? 'Profile source' : 'Profile 来源'} · {view.target.sourceBindingId}
        </small>
      </header>
      <p
        className="pier-quota-state"
        data-reason={view.current.kind === 'unavailable' ? view.current.reason : undefined}
      >
        {view.connectivity === 'offline' ? (en ? 'Offline · ' : '离线 · ') : ''}
        {view.freshness === 'stale' ? (en ? 'Stale · ' : '陈旧观测 · ') : ''}
        {stateText}
      </p>
      {snapshot?.plan && (
        <p>
          {en ? 'Plan' : '套餐'}: {snapshot.plan.label ?? snapshot.plan.id}
        </p>
      )}
      {snapshot && (
        <details>
          <summary>
            {en
              ? `${snapshot.windows.length} quota windows`
              : `${snapshot.windows.length} 个额度窗口`}
          </summary>
          <QuotaWindowDetails windows={snapshot.windows} locale={locale} now={now} />
        </details>
      )}
      {snapshot && (
        <small>
          {en ? 'Observed at' : '最后观测'}: {snapshot.observedAt}
        </small>
      )}
      {snapshot?.extraUsage && (
        <QuotaExtraUsage usage={snapshot.extraUsage} locale={locale} now={now} />
      )}
      {view.fetchedAt && (
        <small>
          {en ? 'Synced at' : '最近同步'}: {view.fetchedAt}
        </small>
      )}
      <QuotaRefreshButton
        view={view}
        now={now}
        locale={locale}
        pending={pending}
        allowed={canRefresh}
        onRefresh={onRefresh}
      />
    </article>
  );
}
