import type { QuotaView, RuntimeQuotaSnapshot } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { MoreIcon } from './icons.tsx';
import { quotaMemberLabel } from './quota-display.ts';
import type { QuotaPresentation } from './quota-presentation.ts';
import { QuotaExtraUsage, QuotaWindowDetails } from './QuotaWindowDetails.tsx';

export interface QuotaDiagnosticsProps {
  view: QuotaView;
  presentation: QuotaPresentation;
  members: readonly QuotaView[];
  locale: UsageLocale;
  now: number;
}

function visibleSnapshotForDiagnostics(
  presentation: QuotaPresentation,
): RuntimeQuotaSnapshot | undefined {
  if (presentation.kind === 'current') return presentation.snapshot;
  if (presentation.kind === 'attention' && presentation.canExposeHistory) {
    return presentation.historySnapshot;
  }
  return undefined;
}

/**
 * Compact header disclosure for raw IDs, UTC timestamps, disabled extra usage,
 * and controlled historical details. Unverified scopes never expose prior
 * account snapshots here.
 */
export function QuotaDiagnostics({
  view,
  presentation,
  members,
  locale,
  now,
}: QuotaDiagnosticsProps) {
  const en = locale === 'en';
  const snapshot = visibleSnapshotForDiagnostics(presentation);
  const label = en ? 'Diagnostics' : '诊断';

  return (
    <details className="pier-qm-diag pier-q-diag" data-testid="quota-card-diagnostics">
      <summary className="pier-qm-diag-trigger" aria-label={label} title={label}>
        <MoreIcon size={14} />
        <span className="pier-usage-sr-only">{label}</span>
      </summary>
      <div className="pier-qm-diag-body">
        <dl className="pier-q-diag-grid">
          <div>
            <dt>{en ? 'Device ID' : '设备 ID'}</dt>
            <dd>{view.target.deviceId}</dd>
          </div>
          <div>
            <dt>
              {members.length > 1 ? (en ? 'Profile bindings' : '共用来源绑定') : 'Profile binding'}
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
        {snapshot?.extraUsage && (
          <QuotaExtraUsage usage={snapshot.extraUsage} locale={locale} now={now} />
        )}
        {snapshot && (
          <>
            {presentation.kind === 'attention' && (
              <p className="pier-qm-diag-history-note">
                {en
                  ? 'Last verified snapshot before this read failed:'
                  : '本次读取失败前的上次已验证快照：'}
              </p>
            )}
            <QuotaWindowDetails windows={snapshot.windows} locale={locale} now={now} />
          </>
        )}
      </div>
    </details>
  );
}
