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
 * Strictly separates:
 * 1. Account identity / generation transitions (`!sameTargetKey`) — newer identity transitions
 *    (including `not-observed` or `scope-unverified`) are never vetoed by the prior account's snapshot.
 * 2. Same-target verification revocation (`scope-unverified`) — newer logout/unverified states
 *    replace stale available snapshots.
 * 3. Same-target snapshot ordering (including same-millisecond tie-breaking via `fetchedAt`).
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
  const existingFetchMs = parseIsoMs(existing.fetchedAt);
  const incomingFetchMs = parseIsoMs(incoming.fetchedAt);
  const bothHaveFetch = existingFetchMs > 0 && incomingFetchMs > 0;

  if (!sameTargetKey) {
    // 1. Account / generation transition: use causal fetch order when both carry `fetchedAt`.
    if (bothHaveFetch) {
      if (incomingFetchMs < existingFetchMs) {
        return { winner: existing, changed: false };
      }
      if (incomingFetchMs > existingFetchMs) {
        return { winner: incoming, changed: true };
      }
      // Exact same-millisecond fetchedAt across different targets/generations:
      if (incomingSnapMs > existingSnapMs) {
        return { winner: incoming, changed: true };
      }
      if (existingSnapMs > incomingSnapMs && incomingSnapMs > 0) {
        return { winner: existing, changed: false };
      }
      if (incomingSnapMs === existingSnapMs && mode === 'list') {
        // Prevent a same-millisecond stale list from regressing e.g. gen-2 back to gen-1.
        return { winner: existing, changed: false };
      }
      return { winner: incoming, changed: true };
    }

    // Missing fetchedAt on one or both sides: never let an old account's snapshot veto a new
    // account that has not been observed yet (`incomingSnapMs < 0`).
    if (incomingSnapMs < 0) {
      return { winner: incoming, changed: true };
    }
    if (existingSnapMs > incomingSnapMs) {
      return { winner: existing, changed: false };
    }
    if (existingSnapMs === incomingSnapMs && mode === 'list') {
      return { winner: existing, changed: false };
    }
    return { winner: incoming, changed: true };
  }

  // 2. Same target verification revocation (`scope-unverified`):
  // - Accept newer `scope-unverified` revocations unless incoming is clearly older.
  // - Never let an older request (e.g. a late list RPC started earlier) resurrect a revoked
  //   `scope-unverified` record back to `available`.
  if (isUnverifiedView(incoming)) {
    const incomingOlderByFetch = bothHaveFetch && incomingFetchMs < existingFetchMs;
    const incomingOlderThanSnap = incomingFetchMs > 0 && existingSnapMs > incomingFetchMs;
    if (incomingOlderByFetch || incomingOlderThanSnap) {
      return { winner: existing, changed: false };
    }
    return { winner: incoming, changed: true };
  }

  if (isUnverifiedView(existing)) {
    if (bothHaveFetch) {
      if (incomingFetchMs < existingFetchMs) {
        return { winner: existing, changed: false };
      }
      if (incomingFetchMs === existingFetchMs && mode === 'list') {
        return { winner: existing, changed: false };
      }
      return { winner: incoming, changed: true };
    }
    if (
      existingFetchMs > 0 &&
      incomingSnapMs > 0 &&
      incomingSnapMs < existingFetchMs &&
      mode === 'list'
    ) {
      return { winner: existing, changed: false };
    }
    return { winner: incoming, changed: true };
  }

  // 3. Same target snapshot ordering: never overwrite a strictly newer observed snapshot.
  if (existingSnapMs > incomingSnapMs) {
    return { winner: existing, changed: false };
  }
  if (incomingSnapMs > existingSnapMs) {
    return { winner: incoming, changed: true };
  }

  // Same-millisecond `observedAt` (or both lack a snapshot): break ties via `fetchedAt` and mode.
  if (bothHaveFetch) {
    if (incomingFetchMs < existingFetchMs) {
      return { winner: existing, changed: false };
    }
    if (incomingFetchMs > existingFetchMs) {
      if (
        mode === 'list' &&
        existing.current.kind === 'available' &&
        incoming.current.kind !== 'available'
      ) {
        return { winner: existing, changed: false };
      }
      return { winner: incoming, changed: true };
    }
  }

  if (mode === 'list' && existing.current.kind === 'available') {
    return { winner: existing, changed: false };
  }

  return { winner: incoming, changed: true };
}

export interface RefreshFailureMergeResult {
  view: QuotaView;
  changed: boolean;
  /** True when the stored mirror now belongs to a different target/account than `baseline`. */
  targetChanged: boolean;
}

/**
 * Conditional merge for a failed active refresh:
 * - Never overwrites a newer snapshot or newer account generation with the pre-refresh `baseline`.
 * - Signals `targetChanged` so callers re-authorize before exposing any switched target view.
 */
export function mergeRefreshFailureView(
  existing: QuotaView | undefined,
  baseline: QuotaView,
  code: QuotaFailureCode,
  baselineObservedAtMs: number,
  baselineFetchedAtMs: number,
): RefreshFailureMergeResult {
  if (existing) {
    if (quotaTargetKey(existing.target) !== quotaTargetKey(baseline.target)) {
      return { view: existing, changed: false, targetChanged: true };
    }
    const existingSnapMs = quotaSnapshotObservedMs(existing);
    if (existingSnapMs > baselineObservedAtMs) {
      return { view: existing, changed: false, targetChanged: false };
    }
    const existingFetchedMs = parseIsoMs(existing.fetchedAt);
    if (
      existing.current.kind === 'available' &&
      baselineFetchedAtMs > 0 &&
      existingFetchedMs > baselineFetchedAtMs
    ) {
      return { view: existing, changed: false, targetChanged: false };
    }
    return {
      view: staleQuotaViewFrom(existing, 'online', code),
      changed: true,
      targetChanged: false,
    };
  }
  return {
    view: staleQuotaViewFrom(baseline, 'online', code),
    changed: true,
    targetChanged: false,
  };
}
