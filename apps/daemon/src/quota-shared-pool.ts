import type {
  LocalQuotaScope,
  QuotaBinding,
  QuotaCapabilities,
  QuotaOwner,
  QuotaTarget,
  QuotaView,
  RuntimeQuotaSnapshot,
} from '@ai-pier/core';
import { abortable, quotaFlightKey, sameTarget, snapshotFresh } from './quota-observations.ts';
import { quotaViewSchema } from './quota-schema.ts';
import { QuotaStore, quotaRecordKey } from './quota-store.ts';

export interface VerifiedPoolSibling {
  binding: QuotaBinding;
  owner: QuotaOwner;
  target: QuotaTarget;
}

export function sharedPoolFlightKey(target: QuotaTarget): string | undefined {
  if (target.owner.kind !== 'runtime') return undefined;
  return JSON.stringify([
    target.deviceId,
    'runtime-pool',
    target.quotaScopeId,
    target.accountGeneration,
  ]);
}

function projectSnapshot(
  snapshot: RuntimeQuotaSnapshot,
  target: QuotaTarget,
  label: string,
): RuntimeQuotaSnapshot {
  return {
    ...snapshot,
    target,
    label: label || snapshot.label,
  };
}

export function projectViewToSibling(
  sourceView: QuotaView,
  siblingTarget: QuotaTarget,
  capabilities: QuotaCapabilities,
  label: string,
  priorLastSnapshot?: RuntimeQuotaSnapshot,
  nextRefreshAt?: string,
): QuotaView {
  const projectedCurrent =
    sourceView.current.kind === 'available'
      ? {
          kind: 'available' as const,
          snapshot: projectSnapshot(sourceView.current.snapshot, siblingTarget, label),
        }
      : sourceView.current;
  const projectedLastSnapshot =
    projectedCurrent.kind === 'available'
      ? projectedCurrent.snapshot
      : sourceView.lastSnapshot
        ? projectSnapshot(sourceView.lastSnapshot, siblingTarget, label)
        : priorLastSnapshot;
  return {
    target: siblingTarget,
    capabilities,
    current: projectedCurrent,
    ...(projectedLastSnapshot && { lastSnapshot: projectedLastSnapshot }),
    freshness: sourceView.freshness,
    connectivity: sourceView.connectivity,
    ...(sourceView.fetchedAt && { fetchedAt: sourceView.fetchedAt }),
    ...(nextRefreshAt
      ? { nextRefreshAt }
      : sourceView.nextRefreshAt
        ? { nextRefreshAt: sourceView.nextRefreshAt }
        : {}),
  };
}

async function probeBindingScope(
  binding: QuotaBinding,
  signal?: AbortSignal,
): Promise<LocalQuotaScope | undefined> {
  signal?.throwIfAborted();
  const pending = binding.quotaScope();
  return signal ? await abortable(pending, signal) : await pending;
}

export async function findVerifiedPoolSiblings(
  deviceId: string,
  target: QuotaTarget,
  bindings: readonly QuotaBinding[],
  isUnverifiedScope: (source: string, owner: QuotaOwner, scope: LocalQuotaScope) => boolean,
  signal?: AbortSignal,
): Promise<VerifiedPoolSibling[]> {
  if (target.owner.kind !== 'runtime') return [];
  if (isUnverifiedScope(target.sourceBindingId, target.owner, target)) return [];
  const siblings: VerifiedPoolSibling[] = [];
  for (const binding of bindings) {
    if (binding.sourceBindingId === target.sourceBindingId) continue;
    const owner: QuotaOwner = { kind: 'runtime', agent: binding.agent };
    const scope = await probeBindingScope(binding, signal);
    if (
      !scope ||
      scope.quotaScopeId !== target.quotaScopeId ||
      scope.accountGeneration !== target.accountGeneration ||
      isUnverifiedScope(binding.sourceBindingId, owner, scope)
    ) {
      continue;
    }
    siblings.push({
      binding,
      owner,
      target: {
        deviceId,
        sourceBindingId: binding.sourceBindingId,
        owner,
        quotaScopeId: scope.quotaScopeId,
        accountGeneration: scope.accountGeneration,
      },
    });
  }
  return siblings;
}

function viewSnapshotTimestamp(view: QuotaView): number {
  const snapshotIso =
    view.current.kind === 'available'
      ? view.current.snapshot.observedAt
      : view.lastSnapshot?.observedAt;
  const iso = snapshotIso ?? view.fetchedAt;
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : -1;
}

function viewDataTier(view: QuotaView): number {
  if (view.current.kind === 'available') return 2;
  if (view.lastSnapshot) return 1;
  return 0;
}

function isBetterPoolCandidate(candidate: QuotaView, current: QuotaView): boolean {
  const candTier = viewDataTier(candidate);
  const currTier = viewDataTier(current);
  // Both carry real snapshots: compare by actual snapshot.observedAt first, then prefer available over failed.
  if (candTier > 0 && currTier > 0) {
    const timeDiff = viewSnapshotTimestamp(candidate) - viewSnapshotTimestamp(current);
    if (timeDiff !== 0) return timeDiff > 0;
    return candTier > currTier;
  }
  if (candTier !== currTier) return candTier > currTier;
  return viewSnapshotTimestamp(candidate) > viewSnapshotTimestamp(current);
}

function pickLatestIso(values: readonly (string | undefined)[]): string | undefined {
  let latest: string | undefined;
  let latestMs = -1;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latest = value;
    }
  }
  return latest;
}

export function resolveSharedCachedView(
  target: QuotaTarget,
  capabilities: QuotaCapabilities,
  label: string,
  selfView: QuotaView | undefined,
  siblings: readonly VerifiedPoolSibling[],
  store: QuotaStore,
): { view: QuotaView | undefined; nextRefreshAt: string | undefined } {
  const poolKey = sharedPoolFlightKey(target);
  const cooldowns: Array<string | undefined> = [
    store.nextAllowed(quotaFlightKey(target)),
    ...(poolKey ? [store.nextAllowed(poolKey)] : []),
  ];
  let best: { view: QuotaView; fromSibling: boolean } | undefined = selfView
    ? { view: selfView, fromSibling: false }
    : undefined;

  for (const sibling of siblings) {
    cooldowns.push(store.nextAllowed(quotaFlightKey(sibling.target)));
    const stored = store.read(quotaRecordKey(sibling.binding.sourceBindingId, sibling.owner));
    if (!stored || !sameTarget(stored.target, sibling.target)) continue;
    if (!best || isBetterPoolCandidate(stored, best.view)) {
      best = { view: stored, fromSibling: true };
    }
  }

  const nextRefreshAt = pickLatestIso(cooldowns);
  if (!best) return { view: undefined, nextRefreshAt };
  if (!best.fromSibling) return { view: best.view, nextRefreshAt };
  return {
    view: projectViewToSibling(
      best.view,
      target,
      capabilities,
      label,
      selfView?.lastSnapshot,
      nextRefreshAt,
    ),
    nextRefreshAt,
  };
}

export async function syncSharedPoolActive(options: {
  deviceId: string;
  view: QuotaView;
  now: number;
  cooldownMs: number;
  bindings: readonly QuotaBinding[];
  store: QuotaStore;
  isUnverifiedScope: (source: string, owner: QuotaOwner, scope: LocalQuotaScope) => boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const { deviceId, view, now, cooldownMs, bindings, store, isUnverifiedScope, signal } = options;
  if (view.current.kind === 'unavailable' && view.current.reason === 'scope-unverified') {
    return;
  }
  const siblings = await findVerifiedPoolSiblings(
    deviceId,
    view.target,
    bindings,
    isUnverifiedScope,
    signal,
  );
  if (siblings.length === 0) return;

  const attemptedAt = new Date(now).toISOString();
  const allowedAt = view.nextRefreshAt ?? new Date(now + cooldownMs).toISOString();
  const poolKey = sharedPoolFlightKey(view.target);
  if (poolKey) {
    store.syncCooldown(poolKey, attemptedAt, allowedAt);
  }

  for (const sibling of siblings) {
    const siblingKey = quotaRecordKey(sibling.binding.sourceBindingId, sibling.owner);
    const siblingFlightKey = quotaFlightKey(sibling.target);
    store.syncCooldown(siblingFlightKey, attemptedAt, allowedAt);
    const previous = store.read(siblingKey);
    const priorSnapshot =
      previous && sameTarget(previous.target, sibling.target)
        ? previous.current.kind === 'available'
          ? previous.current.snapshot
          : previous.lastSnapshot
        : undefined;
    const siblingView = projectViewToSibling(
      view,
      sibling.target,
      sibling.binding.quotaCapabilities,
      sibling.binding.label,
      priorSnapshot,
      store.nextAllowed(siblingFlightKey),
    );
    quotaViewSchema.parse(siblingView);
    store.writeActive(siblingKey, siblingView, siblingFlightKey);
  }
}

export async function isVerifiedRuntimeScope(
  binding: QuotaBinding,
  target: QuotaTarget,
  isUnverifiedScope: (source: string, owner: QuotaOwner, scope: LocalQuotaScope) => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  if (target.owner.kind !== 'runtime') return false;
  if (isUnverifiedScope(target.sourceBindingId, target.owner, target)) return false;
  const live = await probeBindingScope(binding, signal);
  return (
    live !== undefined &&
    live.quotaScopeId === target.quotaScopeId &&
    live.accountGeneration === target.accountGeneration
  );
}

export async function buildPoolReserveKeys(options: {
  deviceId: string;
  target: QuotaTarget;
  binding: QuotaBinding;
  bindings: readonly QuotaBinding[];
  isUnverifiedScope: (source: string, owner: QuotaOwner, scope: LocalQuotaScope) => boolean;
  signal?: AbortSignal;
}): Promise<string[]> {
  const flightKey = quotaFlightKey(options.target);
  const verified = await isVerifiedRuntimeScope(
    options.binding,
    options.target,
    options.isUnverifiedScope,
    options.signal,
  );
  if (!verified) return [flightKey];
  const poolKey = sharedPoolFlightKey(options.target);
  const siblings = await findVerifiedPoolSiblings(
    options.deviceId,
    options.target,
    options.bindings,
    options.isUnverifiedScope,
    options.signal,
  );
  return [
    flightKey,
    ...(poolKey ? [poolKey] : []),
    ...siblings.map((sibling) => quotaFlightKey(sibling.target)),
  ];
}

export async function projectPoolLeaderResult(options: {
  target: QuotaTarget;
  binding: QuotaBinding;
  leaderView: QuotaView;
  store: QuotaStore;
  signal?: AbortSignal;
}): Promise<QuotaView> {
  const { target, binding, leaderView, store, signal } = options;
  const postLive = await probeBindingScope(binding, signal);
  if (
    !postLive ||
    postLive.quotaScopeId !== leaderView.target.quotaScopeId ||
    postLive.accountGeneration !== leaderView.target.accountGeneration ||
    (leaderView.current.kind === 'unavailable' && leaderView.current.reason === 'scope-unverified')
  ) {
    return {
      target,
      capabilities: binding.quotaCapabilities,
      current: { kind: 'unavailable', reason: 'scope-unverified' },
      freshness: 'stale',
      connectivity: 'online',
    };
  }
  const waiterTarget: QuotaTarget = { ...target, ...postLive };
  if (sameTarget(leaderView.target, waiterTarget)) return leaderView;
  const priorRecord = store.read(quotaRecordKey(target.sourceBindingId, target.owner));
  const priorSnapshot =
    priorRecord && sameTarget(priorRecord.target, waiterTarget)
      ? priorRecord.current.kind === 'available'
        ? priorRecord.current.snapshot
        : priorRecord.lastSnapshot
      : undefined;
  return projectViewToSibling(
    leaderView,
    waiterTarget,
    binding.quotaCapabilities,
    binding.label,
    priorSnapshot,
    leaderView.nextRefreshAt,
  );
}

/**
 * Commit-time identity fence for `DeviceQuotaService.refresh()` across all result
 * kinds (`available`, `unavailable`, `failed`). Blocks committing onto a detached
 * or drifted target when logout or account switching happened mid-refresh.
 */
export function isRefreshCommitFenced(options: {
  target: QuotaTarget;
  effectiveTarget: QuotaTarget;
  postLive: LocalQuotaScope | undefined;
  isCanonicalPlaceholder: boolean;
  store: QuotaStore;
}): boolean {
  const { target, effectiveTarget, postLive, isCanonicalPlaceholder, store } = options;
  if (
    store.isScopeDetached(effectiveTarget) ||
    (!postLive && store.isBindingDetached(target.sourceBindingId, target.owner))
  ) {
    return true;
  }
  if (isCanonicalPlaceholder) {
    // A synthetic placeholder without detachment may still record its initial failure probe;
    // however, if a real account appeared mid-refresh without matching effectiveTarget, fence it.
    return (
      postLive !== undefined &&
      (postLive.quotaScopeId !== effectiveTarget.quotaScopeId ||
        postLive.accountGeneration !== effectiveTarget.accountGeneration)
    );
  }
  return (
    !postLive ||
    postLive.quotaScopeId !== effectiveTarget.quotaScopeId ||
    postLive.accountGeneration !== effectiveTarget.accountGeneration
  );
}

/**
 * Reserve any newly established effective scope keys, persist the active refresh view,
 * and fan out verified shared-pool updates to sibling bindings.
 */
export async function commitActiveRefresh(options: {
  deviceId: string;
  key: string;
  initialFlightKey: string;
  effectiveTarget: QuotaTarget;
  capabilities: QuotaCapabilities;
  current: QuotaView['current'];
  previous: QuotaView;
  now: number;
  ttlMs: number;
  cooldownMs: number;
  binding: QuotaBinding;
  bindings: readonly QuotaBinding[];
  store: QuotaStore;
  isUnverifiedScope: (source: string, owner: QuotaOwner, scope: LocalQuotaScope) => boolean;
  signal?: AbortSignal;
  skipSharedPoolSync?: boolean;
}): Promise<QuotaView> {
  const {
    deviceId,
    key,
    initialFlightKey,
    effectiveTarget,
    capabilities,
    current,
    previous,
    now,
    ttlMs,
    cooldownMs,
    binding,
    bindings,
    store,
    isUnverifiedScope,
    signal,
    skipSharedPoolSync,
  } = options;
  const effectiveFlightKey = quotaFlightKey(effectiveTarget);
  if (effectiveFlightKey !== initialFlightKey) {
    const effectivePoolKey =
      effectiveTarget.owner.kind === 'runtime' &&
      !isUnverifiedScope(effectiveTarget.sourceBindingId, effectiveTarget.owner, effectiveTarget)
        ? sharedPoolFlightKey(effectiveTarget)
        : undefined;
    store.reserveAll(
      [effectiveFlightKey, ...(effectivePoolKey ? [effectivePoolKey] : [])],
      now,
      cooldownMs,
    );
  }
  const lastSnapshot =
    current.kind === 'available'
      ? current.snapshot
      : sameTarget(effectiveTarget, previous.target)
        ? previous.lastSnapshot
        : undefined;
  const view: QuotaView = {
    target: effectiveTarget,
    capabilities,
    current,
    ...(lastSnapshot && { lastSnapshot }),
    freshness:
      current.kind === 'available' && snapshotFresh(current.snapshot, now, ttlMs)
        ? 'fresh'
        : 'stale',
    connectivity: 'online',
    fetchedAt: new Date(now).toISOString(),
    nextRefreshAt: store.nextAllowed(effectiveFlightKey),
  };
  quotaViewSchema.parse(view);
  store.writeActive(key, view, effectiveFlightKey);
  if (
    !skipSharedPoolSync &&
    (await isVerifiedRuntimeScope(binding, effectiveTarget, isUnverifiedScope, signal))
  ) {
    await syncSharedPoolActive({
      deviceId,
      view,
      now,
      cooldownMs,
      bindings,
      store,
      isUnverifiedScope,
      signal,
    });
  }
  return view;
}
