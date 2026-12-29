import type { DelegationStatus, MatterDelegation, MatterSessionBinding } from './model.ts';

const ISO_TIMESTAMP_PREFIX = /^\d{4}-\d{2}-\d{2}(?:T|$)/;

/**
 * Parses an ISO-8601 timestamp strictly into epoch milliseconds.
 * Rejects non-ISO or malformed strings (returning `NaN`) so comparisons never silently degrade
 * into lexicographical string ordering.
 */
export function parseValidMatterTimestampMs(ts?: string | null): number {
  if (typeof ts !== 'string') return Number.NaN;
  const trimmed = ts.trim();
  if (!ISO_TIMESTAMP_PREFIX.test(trimmed)) return Number.NaN;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function compareTimestampDesc(a?: string | null, b?: string | null): number {
  const aMs = parseValidMatterTimestampMs(a);
  const bMs = parseValidMatterTimestampMs(b);
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (aValid && bValid) return bMs - aMs;
  if (aValid) return -1;
  if (bValid) return 1;
  return 0;
}

/**
 * Single source of truth for delegation status precedence shared by compact snapshot projection,
 * server attention suppression, and sidebar rendering.
 * Live states strictly outrank terminal states; `completed` and `cancelled` share the same
 * terminal tier and resolve by actual completion timestamp (`completedAt || updatedAt`).
 */
export const delegationPrecedenceRank: Record<DelegationStatus, number> = {
  'needs-human': 0,
  'waiting-approval': 1,
  reviewing: 2,
  active: 3,
  'paused-by-human': 4,
  completed: 5,
  cancelled: 5,
};

export function isLiveDelegation(del: MatterDelegation | undefined): boolean {
  return !!del && del.status !== 'completed' && del.status !== 'cancelled';
}

/**
 * Deterministic total ordering for choosing the canonical delegation for a child session.
 * Returns `< 0` when `a` takes precedence over `b`.
 */
export function compareDelegationPrecedence(a: MatterDelegation, b: MatterDelegation): number {
  const rankDiff = delegationPrecedenceRank[a.status] - delegationPrecedenceRank[b.status];
  if (rankDiff !== 0) return rankDiff;

  if (delegationPrecedenceRank[a.status] === 5) {
    const endDiff = compareTimestampDesc(
      a.completedAt || a.updatedAt,
      b.completedAt || b.updatedAt,
    );
    if (endDiff !== 0) return endDiff;
  }

  const updatedDiff = compareTimestampDesc(a.updatedAt, b.updatedAt);
  if (updatedDiff !== 0) return updatedDiff;

  const createdDiff = compareTimestampDesc(a.createdAt, b.createdAt);
  if (createdDiff !== 0) return createdDiff;

  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export function pickPreferredDelegation(
  current: MatterDelegation | undefined,
  candidate: MatterDelegation,
): MatterDelegation {
  if (!current) return candidate;
  return compareDelegationPrecedence(candidate, current) < 0 ? candidate : current;
}

/**
 * Whether a non-coordinator member binding has explicitly reached a terminal state
 * (`workState` is `done` / `archived`, or its canonical delegation is terminal `completed` /
 * `cancelled` and has not been explicitly restored to `active` with a strictly newer valid
 * timestamp).
 *
 * Shared by both server-side attention suppression and client-side sidebar visibility so both
 * layers always agree.
 */
export function isExplicitlySettledMember(
  binding: MatterSessionBinding | undefined,
  delegation: MatterDelegation | undefined,
): boolean {
  if (!binding || binding.role === 'coordinator') return false;
  const scopedDelegation =
    delegation && delegation.matterId === binding.matterId ? delegation : undefined;
  if (isLiveDelegation(scopedDelegation)) return false;
  if (binding.workState === 'done' || binding.workState === 'archived') return true;
  if (
    scopedDelegation &&
    (scopedDelegation.status === 'completed' || scopedDelegation.status === 'cancelled')
  ) {
    const bindingUpdatedMs = parseValidMatterTimestampMs(binding.updatedAt);
    const delEndMs = parseValidMatterTimestampMs(
      scopedDelegation.completedAt || scopedDelegation.updatedAt,
    );
    const restoredAfterCompletion =
      binding.workState === 'active' &&
      Number.isFinite(bindingUpdatedMs) &&
      Number.isFinite(delEndMs) &&
      bindingUpdatedMs > delEndMs;
    return !restoredAfterCompletion;
  }
  return false;
}
