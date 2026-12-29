import { isAttentionSession, type Session } from '@ai-pier/core';
import {
  compareMatterTimestamps,
  type MatterDelegation,
  type MatterSessionBinding,
} from '../model.ts';

const IDLE_ARCHIVE_MS = 24 * 60 * 60 * 1000;

export function isLiveRunning(s: Session): boolean {
  return s.activity.state === 'running';
}

export function isSessionBusy(s: Session | undefined): boolean {
  return Boolean(s && (isLiveRunning(s) || (s.activity.waiting?.length ?? 0) > 0));
}

export function isLiveAttention(
  s: Session,
  needsHumanIds: ReadonlySet<string>,
  dismissals?: Readonly<Record<string, string>>,
): boolean {
  return needsHumanIds.has(s.id) || isAttentionSession(s, dismissals);
}

export function isLiveDelegation(del: MatterDelegation | undefined): boolean {
  return !!del && del.status !== 'completed' && del.status !== 'cancelled';
}

/**
 * True only for live human-blocking states (`needs-human`, `waiting-approval`, `waiting-input`,
 * or non-empty `activity.waiting`), excluding historical `failed` / `interrupted` remnants.
 */
export function isActiveBlockingAttention(s: Session, needsHumanIds: ReadonlySet<string>): boolean {
  return (
    needsHumanIds.has(s.id) ||
    s.activity.state === 'waiting-approval' ||
    s.activity.state === 'waiting-input' ||
    (s.activity.waiting?.length ?? 0) > 0
  );
}

/**
 * Whether a non-coordinator member binding has explicitly reached a terminal state
 * (`workState` is `done` / `archived`, or its latest delegation is `completed` / `cancelled`
 * without being explicitly restored to `active` afterward).
 */
export function isExplicitlySettledMember(
  binding: MatterSessionBinding | undefined,
  delegation: MatterDelegation | undefined,
): boolean {
  if (!binding || binding.role === 'coordinator') return false;
  if (binding.workState === 'done' || binding.workState === 'archived') return true;
  if (delegation && (delegation.status === 'completed' || delegation.status === 'cancelled')) {
    const delEnd = delegation.completedAt || delegation.updatedAt || '';
    const restoredAfterCompletion =
      binding.workState === 'active' &&
      Boolean(binding.updatedAt) &&
      Boolean(delEnd) &&
      compareMatterTimestamps(binding.updatedAt, delEnd) > 0;
    return !restoredAfterCompletion;
  }
  return false;
}

/**
 * Attention check for a matter-bound session:
 * live blocking states always trigger attention, whereas explicitly settled ordinary members
 * (`done` / `archived` / terminal `completed` or `cancelled` delegation) do not resurface
 * historical native `failed` / `interrupted` alerts.
 */
export function isMatterSessionAttention(
  s: Session,
  binding: MatterSessionBinding | undefined,
  delegation: MatterDelegation | undefined,
  needsHumanIds: ReadonlySet<string>,
  dismissals?: Readonly<Record<string, string>>,
): boolean {
  if (isActiveBlockingAttention(s, needsHumanIds)) return true;
  if (isExplicitlySettledMember(binding, delegation)) return false;
  return isLiveAttention(s, needsHumanIds, dismissals);
}

function maxValidTimestampMs(a?: string, b?: string): number {
  const ta = a ? Date.parse(a) : Number.NaN;
  const tb = b ? Date.parse(b) : Number.NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb)) return Math.max(ta, tb);
  if (Number.isFinite(ta)) return ta;
  if (Number.isFinite(tb)) return tb;
  return Number.NaN;
}

export function isFocusVisibleSession(
  s: Session,
  binding: MatterSessionBinding | undefined,
  delegation: MatterDelegation | undefined,
  needsHumanIds: ReadonlySet<string>,
  dismissals?: Readonly<Record<string, string>>,
  nowMs = Date.now(),
): boolean {
  // Unarchived coordinators are never auto-relegated to Completed & History,
  // regardless of legacy workState='done', historical completed delegations, or idle status.
  if (binding?.role === 'coordinator' && binding.workState !== 'archived') return true;
  if (isLiveRunning(s) || isActiveBlockingAttention(s, needsHumanIds)) return true;
  if (isLiveDelegation(delegation)) return true;
  if (isExplicitlySettledMember(binding, delegation)) return false;
  if (binding?.workState === 'archived') return false;
  if (isLiveAttention(s, needsHumanIds, dismissals)) return true;
  if (
    binding &&
    binding.role !== 'coordinator' &&
    (s.activity.state === 'idle' || s.activity.state === 'unknown')
  ) {
    const lastActivityMs = maxValidTimestampMs(s.updatedAt, binding.updatedAt);
    if (!Number.isFinite(lastActivityMs) || nowMs - lastActivityMs >= IDLE_ARCHIVE_MS) {
      return false;
    }
  }
  return true;
}

/**
 * Whether a coordinator binding belongs in the primary active Leads view.
 * Every unarchived coordinator (`role === 'coordinator' && workState !== 'archived'`)
 * remains unconditionally visible in the active Leads view; handed-over leads are demoted
 * to `role === 'member'` by handover, and explicitly archived leads have `workState === 'archived'`.
 */
export function isActiveCoordinatorSession(binding: MatterSessionBinding | undefined): boolean {
  return Boolean(binding && binding.role === 'coordinator' && binding.workState !== 'archived');
}
