import type { MatterDelegation, MatterMemberSummary } from '../model.ts';
import { mc } from './i18n.ts';
import { Icon } from './Icon.tsx';

const OPEN_STATUSES = new Set([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

/** The unique non-archived coordinator of a matter; null when zero or multiple leads exist. */
export function resolveUniqueCoordinator(members: readonly MatterMemberSummary[]): string | null {
  const leads = members.filter((m) => m.role === 'coordinator' && m.workState !== 'archived');
  return leads.length === 1 ? leads[0].sessionId : null;
}

/** Returns the open delegation for a child session, if any (terminal rows allow rebinding). */
export function openDelegationForChild(
  delegations: readonly MatterDelegation[],
  childSessionId: string,
): MatterDelegation | undefined {
  return delegations.find(
    (d) => d.childSessionId === childSessionId && OPEN_STATUSES.has(d.status),
  );
}

export function MemberBindActions({
  member,
  supervisorId,
  existing,
  busy,
  isEn,
  onBind,
  onGoManual,
}: {
  member: MatterMemberSummary;
  supervisorId: string | null;
  existing?: MatterDelegation;
  busy: boolean;
  isEn: boolean;
  onBind: (childSessionId: string, autoCallback: boolean) => void;
  onGoManual: () => void;
}) {
  const copy = mc(isEn).members;
  if (existing) {
    return (
      <span
        className={
          'matter-bind-status ' + (existing.autoCallback === false ? 'is-observe' : 'is-auto')
        }
        data-testid="matter-member-bound"
        data-auto-callback={existing.autoCallback !== false ? 'true' : 'false'}
        title={existing.autoCallback === false ? copy.bindObserveTitle : copy.bindAutoTitle}
      >
        <Icon name="check" size={11} />
        {existing.autoCallback === false ? copy.statusObserve : copy.statusAuto}
      </span>
    );
  }
  if (!supervisorId) {
    return (
      <button
        type="button"
        className="quiet-link-btn"
        data-testid="matter-member-manual-bind"
        title={copy.noUniqueLead}
        onClick={onGoManual}
      >
        {copy.manualBind}
      </button>
    );
  }
  return (
    <>
      <button
        type="button"
        className="quiet-link-btn matter-bind-btn is-observe"
        data-testid="matter-member-bind-observe"
        disabled={busy}
        title={copy.bindObserveTitle}
        onClick={() => onBind(member.sessionId, false)}
      >
        {busy ? copy.binding : copy.bindObserve}
      </button>
      <button
        type="button"
        className="quiet-link-btn matter-bind-btn is-auto"
        data-testid="matter-member-bind-auto"
        disabled={busy}
        title={copy.bindAutoTitle}
        onClick={() => onBind(member.sessionId, true)}
      >
        {busy ? copy.binding : copy.bindAuto}
      </button>
    </>
  );
}

export function MemberDelegationGuide({
  memberCount,
  bindableCount,
  supervisorId,
  busyMode,
  isEn,
  onBindAll,
  onGoManual,
}: {
  memberCount: number;
  bindableCount: number;
  supervisorId: string | null;
  busyMode: 'observe' | 'auto' | null;
  isEn: boolean;
  onBindAll: (autoCallback: boolean) => void;
  onGoManual: () => void;
}) {
  const copy = mc(isEn).members;
  return (
    <div className="matter-bind-guide" data-testid="matter-bind-guide">
      <div className="matter-bind-guide-head">
        <Icon name="layers" size={15} />
        <strong>{copy.emptyGuideTitle.replace('{n}', String(memberCount))}</strong>
      </div>
      <p>{copy.emptyGuideBody}</p>
      {supervisorId ? (
        <div className="matter-bind-guide-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="matter-bind-all-observe"
            disabled={busyMode !== null || bindableCount === 0}
            onClick={() => onBindAll(false)}
          >
            {busyMode === 'observe' ? copy.binding : copy.bindAllObserve}
          </button>
          <button
            type="button"
            className="btn"
            data-testid="matter-bind-all-auto"
            disabled={busyMode !== null || bindableCount === 0}
            onClick={() => onBindAll(true)}
          >
            {busyMode === 'auto' ? copy.binding : copy.bindAllAuto}
          </button>
        </div>
      ) : (
        <div className="matter-bind-guide-actions">
          <span className="matter-bind-guide-note">{copy.noUniqueLead}</span>
          <button type="button" className="btn" onClick={onGoManual}>
            {copy.manualTitle}
          </button>
        </div>
      )}
    </div>
  );
}
