import type { QuotaView } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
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
  return (
    <article className="pier-quota-card" data-testid="pier-quota-card">
      <header>
        <strong>
          {snapshot?.label ??
            (view.target.owner.kind === 'runtime'
              ? view.target.owner.agent
              : view.target.owner.providerId)}
        </strong>
        <small>
          {en ? 'Profile scope' : 'Profile 归属'} · {view.target.sourceBindingId} ·{' '}
          {view.target.quotaScopeId}
        </small>
      </header>
      <p className="pier-quota-state">
        {view.connectivity === 'offline' ? (en ? 'Offline · ' : '离线 · ') : ''}
        {view.freshness === 'stale' ? (en ? 'Stale · ' : '陈旧观测 · ') : ''}
        {view.current.kind === 'failed'
          ? `${en ? 'Observation failed' : '本次观测失败'}: ${view.current.code}`
          : view.current.kind === 'unavailable'
            ? view.current.reason
            : snapshot?.completeness === 'partial'
              ? en
                ? 'Partial observation'
                : '部分额度未知'
              : en
                ? 'Observed'
                : '已观测'}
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
