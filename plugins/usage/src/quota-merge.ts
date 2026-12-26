import type { QuotaTarget, QuotaView } from '@ai-pier/core';
import { quotaOwnerKey, quotaTargetKey } from './quota-model.ts';

export type QuotaFailureCode = 'timeout' | 'protocol-error' | 'upstream-error';

export function quotaSlotKey(target: Pick<QuotaTarget, 'sourceBindingId' | 'owner'>): string {
  return `${target.sourceBindingId}\0${quotaOwnerKey(target.owner)}`;
}

export function parseIsoMs(raw?: string): number {
  if (!raw) return -1;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : -1;
}

/** Observed timestamp of the underlying quota snapshot (available or lastSnapshot), or -1 if none. */
export function quotaSnapshotObservedMs(view: QuotaView): number {
  const iso =
    view.current.kind === 'available'
      ? view.current.snapshot.observedAt
      : view.lastSnapshot?.observedAt;
  return parseIsoMs(iso);
}

/** Monotonic ordering timestamp for a quota view, preferring snapshot observation time over fetch time. */
export function quotaViewOrderMs(view: QuotaView): number {
  return Math.max(quotaSnapshotObservedMs(view), parseIsoMs(view.fetchedAt));
}

function isUnverifiedView(view: QuotaView): boolean {
  return view.current.kind === 'unavailable' && view.current.reason === 'scope-unverified';
}

export function staleQuotaViewFrom(
  view: QuotaView,
  connectivity: 'online' | 'offline',
  code?: QuotaFailureCode,
): QuotaView {
  const lastSnapshot =
    view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
  return {
    ...view,
    ...(code && { current: { kind: 'failed', code } }),
    ...(lastSnapshot && { lastSnapshot }),
    freshness: 'stale',
    connectivity,
  };
}

/**
 * Monotonic merge between an existing mirror record and an incoming view for the same
 * `(deviceId, sourceBindingId, owner)` slot.
 *
 * Guarantees:
 * - A stale `list` RPC returning late never overwrites a newer `refresh` / `read` snapshot.
 * - A stale `read` / `write` never rolls back a strictly newer observed snapshot.
 */
export function mergeMonotonicQuotaView(
  existing: QuotaView | undefined,
  incoming: QuotaView,
  mode: 'list' | 'write',
): { winner: QuotaView; changed: boolean } {
  if (!existing) {
    return { winner: incoming, changed: true };
  }

  const sameTargetKey = quotaTargetKey(existing.target) === quotaTargetKey(incoming.target);
  const existingSnapMs = quotaSnapshotObservedMs(existing);
  const incomingSnapMs = quotaSnapshotObservedMs(incoming);

  if (!sameTargetKey) {
    // Account generation or scope changed. Guard against a late list/read reverting to an older scope.
    if (existingSnapMs > incomingSnapMs && !isUnverifiedView(existing)) {
      if (mode === 'list' || existing.current.kind === 'available') {
        return { winner: existing, changed: false };
      }
    }
    if (
      mode === 'list' &&
      existingSnapMs === incomingSnapMs &&
      existingSnapMs < 0 &&
      parseIsoMs(existing.fetchedAt) > parseIsoMs(incoming.fetchedAt)
    ) {
      return { winner: existing, changed: false };
    }
    return { winner: incoming, changed: true };
  }

  // Same target scope & generation: never overwrite a strictly newer observed snapshot.
  if (existingSnapMs > incomingSnapMs) {
    return { winner: existing, changed: false };
  }

  if (existingSnapMs === incomingSnapMs) {
    // Never let a stale list downgrade an already-available snapshot with a non-available state
    // when no newer observation occurred.
    if (
      mode === 'list' &&
      existing.current.kind === 'available' &&
      incoming.current.kind !== 'available'
    ) {
      return { winner: existing, changed: false };
    }
    // If both lack a newer observation and existing was fetched strictly later, keep existing.
    if (
      existingSnapMs < 0 &&
      parseIsoMs(existing.fetchedAt) > parseIsoMs(incoming.fetchedAt) &&
      existing.current.kind === incoming.current.kind
    ) {
      return { winner: existing, changed: false };
    }
  }

  return { winner: incoming, changed: true };
}

/**
 * Conditional merge for a failed active refresh:
 * - Never overwrites a newer snapshot or newer account generation with the pre-refresh `baseline`.
 * - Only marks failure state when the stored record has not advanced past `baseline`.
 */
export function mergeRefreshFailureView(
  existing: QuotaView | undefined,
  baseline: QuotaView,
  code: QuotaFailureCode,
  baselineObservedAtMs: number,
  baselineFetchedAtMs: number,
): { view: QuotaView; changed: boolean } {
  if (existing) {
    if (quotaTargetKey(existing.target) !== quotaTargetKey(baseline.target)) {
      return { view: existing, changed: false };
    }
    const existingSnapMs = quotaSnapshotObservedMs(existing);
    if (existingSnapMs > baselineObservedAtMs) {
      return { view: existing, changed: false };
    }
    const existingFetchedMs = parseIsoMs(existing.fetchedAt);
    if (
      existing.current.kind === 'available' &&
      baselineFetchedAtMs > 0 &&
      existingFetchedMs > baselineFetchedAtMs
    ) {
      return { view: existing, changed: false };
    }
    return {
      view: staleQuotaViewFrom(existing, 'online', code),
      changed: true,
    };
  }
  return {
    view: staleQuotaViewFrom(baseline, 'online', code),
    changed: true,
  };
}
