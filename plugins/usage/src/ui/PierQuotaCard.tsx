import type { QuotaView } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import {
  quotaChannelName,
  quotaMemberLabel,
  quotaPlanBadge,
  quotaStatusView,
} from './quota-display.ts';
import { QuotaWindowRows } from './QuotaWindowRows.tsx';
import { QuotaRefreshIconButton } from './QuotaRefreshIconButton.tsx';
import { QuotaWindowDetails, QuotaExtraUsage, quotaRefreshReason } from './QuotaWindowDetails.tsx';

export function PierQuotaCard({
  view,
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
  sharedMembers?: readonly QuotaView[];
  titleOverride?: string;
  sharedBadge?: string;
  locale?: UsageLocale;
  now: number;
  pending: boolean;
  canRefresh?: boolean;
  onRefresh(): void;
}) {
  const snapshot = view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
  const en = locale === 'en';
  const name = titleOverride ?? quotaChannelName(view);
  const plan = quotaPlanBadge(view);
  const status = quotaStatusView(view, now, locale);
  const members = sharedMembers && sharedMembers.length > 0 ? sharedMembers : [view];
  const refreshReason = quotaRefreshReason(view, canRefresh, now, locale);
  const staleActionable = status?.tone === 'stale' && !refreshReason && !pending;
  const needsAttention =
    view.current.kind === 'unavailable' &&
    view.current.reason !== 'unsupported' &&
    view.current.reason !== 'not-subscription';

  const statusNode =
    status && status.tone === 'stale' ? (
      <button
        type="button"
        className="pier-quota-state pier-q-state-btn"
        data-tone="stale"
        onClick={staleActionable ? onRefresh : undefined}
        disabled={!staleActionable}
        title={staleActionable ? (en ? 'Refresh now' : '立即刷新') : status.label}
      >
        <span className="pier-q-state-dot" aria-hidden="true" />
        <span className="pier-q-state-text">{status.label}</span>
      </button>
    ) : status && status.tone !== 'fresh' ? (
      <p
        className="pier-quota-state"
        data-tone={status.tone === 'neutral' ? 'neutral' : status.tone === 'err' ? 'err' : 'warn'}
        data-reason={view.current.kind === 'unavailable' ? view.current.reason : undefined}
        role={status.tone === 'err' ? 'alert' : undefined}
        title={status.label}
      >
        {status.tone === 'err' && <span className="pier-q-state-dot is-err" aria-hidden="true" />}
        <span className="pier-q-state-text">{status.label}</span>
      </p>
    ) : snapshot ? (
      <p className="pier-q-updated" data-testid="quota-card-updated" title={status?.label}>
        <span className="pier-q-state-text">{status?.label}</span>
      </p>
    ) : null;

  const inlineFooterStatus = !needsAttention && Boolean(statusNode);

  return (
    <article
      className="pier-quota-card pier-q-card"
      data-testid="pier-quota-card"
      data-state={view.current.kind}
      data-tier={
        view.current.kind === 'available' || view.lastSnapshot
          ? 'quota'
          : needsAttention
            ? 'attention'
            : 'quiet'
      }
    >
      <header className="pier-q-head">
        <div className="pier-q-titlewrap">
          <strong className="pier-q-name" title={name}>
            {name}
          </strong>
          {sharedBadge && (
            <span className="pier-q-shared" data-testid="quota-shared-badge" title={sharedBadge}>
              {sharedBadge}
            </span>
          )}
          {plan && (
            <span className="pier-q-plan" data-testid="quota-plan-badge">
              {plan}
            </span>
          )}
        </div>
        <QuotaRefreshIconButton
          view={view}
          now={now}
          pending={pending}
          allowed={canRefresh}
          locale={locale}
          onRefresh={onRefresh}
        />
      </header>

      {snapshot && snapshot.windows.length > 0 && (
        <QuotaWindowRows windows={snapshot.windows} locale={locale} now={now} />
      )}

      {needsAttention && statusNode}

      {needsAttention && (
        <button
          type="button"
          className="pier-q-attention-btn"
          data-testid="quota-card-sync"
          disabled={Boolean(refreshReason) || pending}
          title={refreshReason}
          onClick={onRefresh}
        >
          {pending ? (en ? 'Syncing…' : '同步中…') : en ? 'Sync quota' : '同步额度'}
        </button>
      )}

      {snapshot?.extraUsage && (
        <QuotaExtraUsage usage={snapshot.extraUsage} locale={locale} now={now} />
      )}

      <div className={`pier-q-footer${inlineFooterStatus ? '' : ' is-solo'}`}>
        {inlineFooterStatus && <div className="pier-q-footer-status">{statusNode}</div>}
        <details className="pier-q-diag" data-testid="quota-card-diagnostics">
          <summary>{en ? 'Diagnostics' : '诊断'}</summary>
          <dl className="pier-q-diag-grid">
            <div>
              <dt>{en ? 'Device ID' : '设备 ID'}</dt>
              <dd>{view.target.deviceId}</dd>
            </div>
            <div>
              <dt>
                {members.length > 1
                  ? en
                    ? 'Profile bindings'
                    : '共用来源绑定'
                  : 'Profile binding'}
              </dt>
              <dd>
                {members.length > 1 ? (
                  <ul className="pier-q-diag-bindings" data-testid="quota-shared-bindings">
                    {members.map((member) => (
                      <li key={member.target.sourceBindingId}>
                        {quotaMemberLabel(member)} · {member.target.sourceBindingId}
                      </li>
                    ))}
                  </ul>
                ) : (
                  view.target.sourceBindingId
                )}
              </dd>
            </div>
            <div>
              <dt>Scope</dt>
              <dd>{view.target.quotaScopeId}</dd>
            </div>
            <div>
              <dt>{en ? 'Account generation' : '账户代际'}</dt>
              <dd>{view.target.accountGeneration}</dd>
            </div>
            {snapshot && (
              <div>
                <dt>{en ? 'Observed at (UTC)' : '最后观测 (UTC)'}</dt>
                <dd>{snapshot.observedAt}</dd>
              </div>
            )}
            {view.fetchedAt && (
              <div>
                <dt>{en ? 'Synced at (UTC)' : '最近同步 (UTC)'}</dt>
                <dd>{view.fetchedAt}</dd>
              </div>
            )}
            {view.current.kind === 'failed' && (
              <div>
                <dt>{en ? 'Error code' : '错误码'}</dt>
                <dd>{view.current.code}</dd>
              </div>
            )}
          </dl>
          {snapshot && <QuotaWindowDetails windows={snapshot.windows} locale={locale} now={now} />}
        </details>
      </div>
    </article>
  );
}
