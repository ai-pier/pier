import { useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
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

/** The non-archived coordinators of a matter. */
export function coordinatorsOf(members: readonly MatterMemberSummary[]): MatterMemberSummary[] {
  return members.filter((m) => m.role === 'coordinator' && m.workState !== 'archived');
}

/** The unique non-archived coordinator of a matter; null when zero or multiple leads exist. */
export function resolveUniqueCoordinator(members: readonly MatterMemberSummary[]): string | null {
  const leads = coordinatorsOf(members);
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

function LeadPicker({
  coordinators,
  value,
  onChange,
  isEn,
  testid,
}: {
  coordinators: readonly MatterMemberSummary[];
  value: string;
  onChange: (id: string) => void;
  isEn: boolean;
  testid: string;
}) {
  const copy = mc(isEn).members;
  return (
    <PierSelect
      className="matter-lead-picker"
      variant="compact"
      locale={isEn ? 'en' : 'zh'}
      value={value}
      onChange={onChange}
      ariaLabel={copy.leadPickerLabel}
      title={copy.leadPickerLabel}
      testId={testid}
      options={coordinators.map((lead) => ({
        value: lead.sessionId,
        label: lead.title || lead.sessionId.slice(-12),
      }))}
    />
  );
}

export function MemberBindActions({
  member,
  coordinators,
  existing,
  busy,
  isEn,
  onBind,
  onGoManual,
}: {
  member: MatterMemberSummary;
  coordinators: readonly MatterMemberSummary[];
  existing?: MatterDelegation;
  busy: boolean;
  isEn: boolean;
  onBind: (childSessionId: string, supervisorSessionId: string) => void;
  onGoManual: () => void;
}) {
  const copy = mc(isEn).members;
  const [leadId, setLeadId] = useState(coordinators[0]?.sessionId ?? '');
  if (existing) {
    return (
      <span
        className="matter-bind-status is-bound"
        data-testid="matter-member-bound"
        title={copy.bindTitle}
      >
        <Icon name="check" size={11} />
        {copy.statusDelegated}
      </span>
    );
  }
  if (coordinators.length === 0) {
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
  const effectiveLeadId = coordinators.some((c) => c.sessionId === leadId)
    ? leadId
    : coordinators[0].sessionId;
  return (
    <span className="matter-bind-actions">
      {coordinators.length > 1 && (
        <LeadPicker
          coordinators={coordinators}
          value={effectiveLeadId}
          onChange={setLeadId}
          isEn={isEn}
          testid="matter-member-lead-picker"
        />
      )}
      <button
        type="button"
        className="quiet-link-btn matter-bind-btn"
        data-testid="matter-member-bind"
        disabled={busy}
        title={copy.bindTitle}
        onClick={() => onBind(member.sessionId, effectiveLeadId)}
      >
        {busy ? copy.binding : copy.bind}
      </button>
    </span>
  );
}

export function MemberDelegationGuide({
  memberCount,
  bindableCount,
  coordinators,
  busy,
  isEn,
  onBindAll,
  onGoManual,
}: {
  memberCount: number;
  bindableCount: number;
  coordinators: readonly MatterMemberSummary[];
  busy: boolean;
  isEn: boolean;
  onBindAll: (supervisorSessionId: string) => void;
  onGoManual: () => void;
}) {
  const copy = mc(isEn).members;
  const [leadId, setLeadId] = useState(coordinators[0]?.sessionId ?? '');
  const effectiveLeadId = coordinators.some((c) => c.sessionId === leadId)
    ? leadId
    : (coordinators[0]?.sessionId ?? '');
  return (
    <div className="matter-bind-guide" data-testid="matter-bind-guide">
      <div className="matter-bind-guide-head">
        <Icon name="layers" size={15} />
        <strong>{copy.emptyGuideTitle.replace('{n}', String(memberCount))}</strong>
      </div>
      <p>{copy.emptyGuideBody}</p>
      {coordinators.length > 0 ? (
        <div className="matter-bind-guide-actions">
          {coordinators.length > 1 && (
            <LeadPicker
              coordinators={coordinators}
              value={effectiveLeadId}
              onChange={setLeadId}
              isEn={isEn}
              testid="matter-bind-all-lead-picker"
            />
          )}
          <button
            type="button"
            className="btn btn-primary"
            data-testid="matter-bind-all"
            disabled={busy || bindableCount === 0 || !effectiveLeadId}
            onClick={() => onBindAll(effectiveLeadId)}
          >
            {busy ? copy.binding : copy.bindAll}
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
