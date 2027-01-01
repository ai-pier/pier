import { isAttentionSession, isLiveRunningActivity, type Session } from '@ai-pier/core';
import {
  isExplicitlySettledMember,
  isLiveDelegation,
  parseValidMatterTimestampMs,
} from '../delegation-precedence.ts';
import type { MatterDelegation, MatterSessionBinding } from '../model.ts';

export { isExplicitlySettledMember, isLiveDelegation, parseValidMatterTimestampMs };

export const IDLE_ARCHIVE_MS = 24 * 60 * 60 * 1000;

export function isLiveRunning(s: Session): boolean {
  return isLiveRunningActivity(s.activity);
}

export function isSessionBusy(s: Session | undefined): boolean {
  return Boolean(s && isLiveRunningActivity(s.activity));
}

export function isLiveAttention(
  s: Session,
  needsHumanIds: ReadonlySet<string>,
  dismissals?: Readonly<Record<string, string>>,
): boolean {
  return needsHumanIds.has(s.id) || isAttentionSession(s, dismissals);
}

/**
 * Checks whether a session has a `needs-human` escalation in the current matter context.
 * Supports both matter-scoped composite keys (`${matterId}\0${sessionId}`) for matter views
 * and plain session IDs for standalone/unit-test callers.
 */
function hasNeedsHumanSignal(
  sessionId: string,
  needsHumanIds: ReadonlySet<string>,
  binding?: MatterSessionBinding,
  delegation?: MatterDelegation,
): boolean {
  if (
    delegation?.status === 'needs-human' &&
    (!binding || delegation.matterId === binding.matterId)
  ) {
    return true;
  }
  if (binding && needsHumanIds.has(`${binding.matterId}\0${sessionId}`)) return true;
  return needsHumanIds.has(sessionId);
}

/**
 * True only for live human-blocking states (`needs-human`, `waiting-approval`, `waiting-input`,
 * or non-empty `activity.waiting`), excluding historical `failed` / `interrupted` remnants.
 */
export function isActiveBlockingAttention(
  s: Session,
  needsHumanIds: ReadonlySet<string>,
  binding?: MatterSessionBinding,
  delegation?: MatterDelegation,
): boolean {
  return (
    hasNeedsHumanSignal(s.id, needsHumanIds, binding, delegation) ||
    s.activity.state === 'waiting-approval' ||
    s.activity.state === 'waiting-input' ||
    (s.activity.waiting?.length ?? 0) > 0
  );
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
  now = Date.now(),
): boolean {
  if (isActiveBlockingAttention(s, needsHumanIds, binding, delegation)) return true;
  if (isExplicitlySettledMember(binding, delegation)) return false;
  return isAttentionSession(s, dismissals, now);
}

export function maxValidTimestampMs(a?: string, b?: string): number {
  const ta = parseValidMatterTimestampMs(a);
  const tb = parseValidMatterTimestampMs(b);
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
  if (isLiveRunning(s) || isActiveBlockingAttention(s, needsHumanIds, binding, delegation)) {
    return true;
  }
  if (isLiveDelegation(delegation)) return true;
  if (isExplicitlySettledMember(binding, delegation)) return false;
  if (binding?.workState === 'archived') return false;
  if (isAttentionSession(s, dismissals)) return true;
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
