import type { DelegationStatus, MatterDelegation, MatterSessionBinding } from './model.ts';

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):(\d{2}))?)?$/;

const ASCII_EDGE_WHITESPACE_RE = /^[ \t\r\n]+|[ \t\r\n]+$/g;

/**
 * Strips only ASCII whitespace (`' '`, `\t`, `\r`, `\n`) from both ends so JS, SQLite
 * (`trim(x, char(32, 9, 10, 13))`), and PostgreSQL (`btrim(x, E' \t\r\n')`) share an
 * identical whitespace character set and reject exotic Unicode spaces (e.g. `\u00a0`, `\u3000`).
 */
export function trimAsciiWhitespace(value: string): string {
  return value.replace(ASCII_EDGE_WHITESPACE_RE, '');
}

/**
 * Parses an ISO-8601 timestamp strictly into epoch milliseconds.
 * Rejects non-ISO strings, malformed components, exotic Unicode whitespace, and calendar
 * overflows (such as `2026-02-30` or `2025-02-29`, which V8's `Date.parse` would silently roll
 * forward into March) by round-tripping the parsed year/month/day through `setUTCFullYear`.
 */
export function parseValidMatterTimestampMs(ts?: string | null): number {
  if (typeof ts !== 'string') return Number.NaN;
  const trimmed = trimAsciiWhitespace(ts);
  const match = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return Number.NaN;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return Number.NaN;

  const checkDate = new Date(0);
  checkDate.setUTCFullYear(year, month - 1, day);
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return Number.NaN;
  }

  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return Number.NaN;
    if (match[8] !== undefined) {
      const tzHour = Number(match[8]);
      const tzMinute = Number(match[9]);
      if (tzHour > 23 || tzMinute > 59) return Number.NaN;
    }
  }

  // Interpret timezone-less ISO date-times (e.g. `2026-01-01T06:00:00`) as UTC so JS,
  // SQLite (`unixepoch`), and PostgreSQL (`make_timestamp ... AT TIME ZONE 'UTC'`) agree
  // 100% deterministically regardless of host `TZ` (e.g. `TZ=Asia/Shanghai` vs `TZ=UTC`).
  const utcNormalized = match[4] !== undefined && match[7] === undefined ? `${trimmed}Z` : trimmed;
  const ms = Date.parse(utcNormalized);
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
      trimAsciiWhitespace(a.completedAt ?? '') || a.updatedAt,
      trimAsciiWhitespace(b.completedAt ?? '') || b.updatedAt,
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
      trimAsciiWhitespace(scopedDelegation.completedAt ?? '') || scopedDelegation.updatedAt,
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
