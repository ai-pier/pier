import { PierError, type Activity, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, PluginOperationRecord } from '@ai-pier/core/plugin';
import { classifyCallbackFailure, isTransientCallbackFailure } from './callback-errors.ts';
import {
  delegationEscalationAlertedRevision,
  delegationEscalationAlertRequestId,
  delegationEscalationAlertState,
} from './callback-state.ts';
import { isSupervisorBusy } from './child-round.ts';
import type { Matter, MatterDelegation, MatterSessionBinding } from './model.ts';
import type { ParentEscalationDispatchGroup } from './parent-escalation-dispatch.ts';
import {
  isParentCoordinatorSessionLive,
  resolveSingleHopParentTarget,
  type ParentTargetStoreLike,
  type VerifiedParentAlert,
} from './parent-escalation-format.ts';
import type { MattersStoreLike } from './store-types.ts';

export const MAX_PENDING_ENTRIES = 512;
export const MAX_DEFERRED_ENTRIES = 256;
export const MAX_KNOWN_BUSY_PARENTS = 512;

export interface PendingParentAlert {
  delegationId: string;
  escalationRevision: number;
  parentMatterId?: string;
  dueAt?: number;
  /** Non-empty only when replaying a `claimed` alert after `operation_not_found` recovery. */
  claimedRequestId?: string;
}

/** Add or refresh a key in a bounded Set, returning `true` if an oldest entry was evicted. */
export function addBoundedSet<T>(set: Set<T>, value: T, maxEntries: number): boolean {
  let evicted = false;
  if (set.has(value)) {
    set.delete(value);
  } else if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
      evicted = true;
    }
  }
  set.add(value);
  return evicted;
}

/**
 * Insert or update an entry in a bounded Map without evicting existing unconsumed entries.
 * Returns `false` when already at `maxEntries` for a new key so callers record a persistent
 * backlog watermark instead of silently dropping records.
 */
export function trySetBoundedMapNoEvict<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): boolean {
  if (map.has(key)) {
    map.set(key, value);
    return true;
  }
  if (map.size >= maxEntries) return false;
  map.set(key, value);
  return true;
}

/**
 * Check whether a set of keys fits atomically into a bounded Map without splitting a
 * multi-delegation batch that shares one deterministic `requestId`.
 */
export function canFitBoundedKeys<K>(
  map: ReadonlyMap<K, unknown>,
  keys: readonly K[],
  maxEntries: number,
): boolean {
  let needed = 0;
  for (const key of keys) {
    if (!map.has(key)) needed += 1;
  }
  return map.size + needed <= maxEntries;
}

export function createCachedParentTargetStore(store: ParentTargetStoreLike): ParentTargetStoreLike {
  const matterCache = new Map<string, Promise<Matter | undefined>>();
  const bindingsCache = new Map<string, Promise<MatterSessionBinding[]>>();
  return {
    getMatter(id: string) {
      let cached = matterCache.get(id);
      if (!cached) matterCache.set(id, (cached = Promise.resolve(store.getMatter(id))));
      return cached;
    },
    listBindings(matterId: string) {
      let cached = bindingsCache.get(matterId);
      if (!cached)
        bindingsCache.set(matterId, (cached = Promise.resolve(store.listBindings(matterId))));
      return cached;
    },
  };
}

export function stripAlertDueAt(entry: PendingParentAlert): PendingParentAlert {
  return {
    delegationId: entry.delegationId,
    escalationRevision: entry.escalationRevision,
    ...(entry.parentMatterId && { parentMatterId: entry.parentMatterId }),
    ...(entry.claimedRequestId && { claimedRequestId: entry.claimedRequestId }),
  };
}

/** Drain in-memory `deferred` matches and targeted `pending` recoveries into one deduplicated batch. */
export function drainMatchedSupervisorAlerts(
  deferred: Map<string, PendingParentAlert>,
  pending: Map<string, PendingParentAlert>,
  activeMatters: ReadonlySet<string>,
  recoveredIds: readonly string[],
): PendingParentAlert[] {
  const matched = new Map<string, PendingParentAlert>();
  for (const [key, entry] of deferred) {
    if (entry.parentMatterId && !activeMatters.has(entry.parentMatterId)) continue;
    deferred.delete(key);
    matched.set(key, entry);
  }
  for (const id of recoveredIds) {
    const entry = pending.get(id);
    if (!entry) continue;
    pending.delete(id);
    if (!matched.has(id)) matched.set(id, stripAlertDueAt(entry));
  }
  return [...matched.values()];
}

export function makeAlertEntry(
  target: VerifiedParentAlert,
  extra?: { dueAt?: number; claimedRequestId?: string },
): PendingParentAlert {
  return {
    delegationId: target.delegation.id,
    escalationRevision: target.delegation.escalationRevision,
    parentMatterId: target.parentMatter.id,
    ...(extra?.dueAt !== undefined && { dueAt: extra.dueAt }),
    ...(extra?.claimedRequestId && { claimedRequestId: extra.claimedRequestId }),
  };
}

export const DEFAULT_PARENT_ESCALATION_RETRY_BACKOFF_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000, 60_000,
];
export const MAX_PARENT_ESCALATION_AUTO_RETRIES = 5;

export function resolveParentAlertRetryDelayMs(
  attempt: number,
  schedule: readonly number[] = DEFAULT_PARENT_ESCALATION_RETRY_BACKOFF_MS,
): number {
  const effective = schedule.length > 0 ? schedule : DEFAULT_PARENT_ESCALATION_RETRY_BACKOFF_MS;
  const idx = Math.min(Math.max(0, attempt - 1), effective.length - 1);
  return Math.max(0, effective[idx]!);
}

export function previousRevisionForClaimed(escalationRevision: number): number | null {
  return escalationRevision > 1 ? escalationRevision - 1 : null;
}

export type SendInProgressJournalProbe = 'completed' | 'in_flight_or_unknown' | 'safe_to_rollback';

/**
 * Before rolling back a `claimed` alert on `send_in_progress`, confirm SendJournal has not
 * already accepted or completed the same `requestId` (e.g. concurrent replay race).
 */
export async function probeParentAlertSendInProgress(
  host: PierPluginServerHost,
  requestId: string,
): Promise<SendInProgressJournalProbe> {
  if (typeof host.readOperation !== 'function') return 'safe_to_rollback';
  try {
    const op = await host.readOperation(requestId);
    if (!op || op.requestId !== requestId) return 'safe_to_rollback';
    if (op.state === 'completed') return 'completed';
    if (op.state === 'submitted' || op.state === 'unknown') return 'in_flight_or_unknown';
    return 'safe_to_rollback';
  } catch (error) {
    host.log('warn', 'pier.matters.parent_escalation_probe_failed', {
      requestId,
      code: error instanceof PierError ? error.code : 'operation_lookup_failed',
    });
    return 'in_flight_or_unknown';
  }
}

async function applyOperationOutcomeToClaimedGroup(params: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  requestId: string;
  group: readonly MatterDelegation[];
  op: PluginOperationRecord;
  onReleased: (delegation: MatterDelegation) => void | Promise<void>;
}): Promise<void> {
  const { store, host, requestId, group, op, onReleased } = params;
  if (op.requestId !== requestId) return;

  if (op.state === 'completed') {
    for (const d of group) {
      await store.markDelegationEscalationAlertDelivered(d.id, d.escalationRevision, requestId);
    }
    host.log('info', 'pier.matters.parent_escalation_recovered_delivered', {
      requestId,
      delegationCount: group.length,
      delegationIds: group.map((d) => d.id),
    });
    return;
  }

  if (op.state === 'submitted' || op.state === 'unknown') {
    // Strictly fail-closed: keep `claimed` without releasing or double-sending.
    return;
  }

  if (op.state === 'failed') {
    const code = op.error?.code ?? 'send_failed';
    if (isTransientCallbackFailure(code)) {
      for (const d of group) {
        await store.releaseDelegationEscalationAlert(
          d.id,
          d.escalationRevision,
          previousRevisionForClaimed(d.escalationRevision),
          requestId,
        );
        const refreshed = await store.getDelegation(d.id);
        if (refreshed) await onReleased(refreshed);
      }
      return;
    }
    if (classifyCallbackFailure(code) === 'permanent') {
      for (const d of group) {
        await store.markDelegationEscalationAlertFailed(d.id, d.escalationRevision, requestId);
      }
    }
    // `delivery_unknown` or unclassified failure: keep `claimed`, never auto-resend.
  }
}

/**
 * Startup reconciliation for `claimed` escalation alerts using SendJournal as single source of
 * truth: `completed` -> delivered; transient `failed` -> release; permanent `failed` -> failed;
 * `operation_not_found` -> replay under same `requestId`; `submitted`/`unknown`/error -> hold.
 */
export async function recoverClaimedEscalationAlerts(params: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  isStopping: () => boolean;
  onReleased: (delegation: MatterDelegation) => void | Promise<void>;
  onReplayClaimed: (requestId: string, group: readonly MatterDelegation[]) => void | Promise<void>;
}): Promise<void> {
  const { store, host, isStopping, onReleased, onReplayClaimed } = params;
  if (isStopping()) return;
  const claimedRows = await store.listClaimedEscalationAlerts();
  if (isStopping() || claimedRows.length === 0) return;

  const byRequestId = new Map<string, MatterDelegation[]>();
  for (const d of claimedRows) {
    const reqId = delegationEscalationAlertRequestId(d);
    if (!reqId) continue;
    const list = byRequestId.get(reqId);
    if (list) list.push(d);
    else byRequestId.set(reqId, [d]);
  }

  for (const [requestId, group] of byRequestId) {
    if (isStopping()) return;
    if (typeof host.readOperation !== 'function') continue;
    let op: PluginOperationRecord | undefined;
    try {
      op = await host.readOperation(requestId);
    } catch (error) {
      host.log('warn', 'pier.matters.parent_escalation_recovery_lookup_failed', {
        requestId,
        delegationCount: group.length,
        code: error instanceof PierError ? error.code : 'operation_lookup_failed',
      });
      continue;
    }
    if (isStopping()) return;
    if (!op) {
      await onReplayClaimed(requestId, group);
      continue;
    }
    await applyOperationOutcomeToClaimedGroup({
      store,
      host,
      requestId,
      group,
      op,
      onReleased,
    });
  }
}

/**
 * Populate bounded `pending` / `deferred` maps from persisted unalerted and `claimed` escalations.
 * `skipParentSessionIds` skips known-busy parents (flagging `onDeferredOverflow` while continuing
 * to scan); `onlyParentSessionId` loads only that parent's backlog into `pending`.
 */
export async function loadParentEscalationBacklog(p: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  isStopping: () => boolean;
  pending: Map<string, PendingParentAlert>;
  queuedEntries: ReadonlyMap<string, PendingParentAlert>;
  deferred: Map<string, PendingParentAlert>;
  inFlightDelegationIds: ReadonlySet<string>;
  debounceMs: number;
  skipParentSessionIds?: ReadonlySet<string>;
  onlyParentSessionId?: string;
  loadedPendingIds?: string[];
  onPendingOverflow: () => void;
  onDeferredOverflow: () => void;
}): Promise<{ loadedPendingIds: string[] }> {
  const loadedPendingIds = p.loadedPendingIds ?? [];
  if (p.isStopping()) return { loadedPendingIds };

  const cachedStore = createCachedParentTargetStore(p.store);
  const deferredParentMatters = new Set<string>();
  if (p.onlyParentSessionId === undefined) {
    for (const entry of p.deferred.values()) {
      if (entry.parentMatterId) deferredParentMatters.add(entry.parentMatterId);
    }
  }
  const hasDeferredTargets = deferredParentMatters.size > 0;
  let pendingOverflowed = false;
  let deferredOverflowed = false;

  const isTracked = (d: MatterDelegation, claimedRequestId?: string): boolean => {
    if (p.inFlightDelegationIds.has(d.id)) return true;
    for (const map of [p.pending, p.deferred] as const) {
      const existing = map.get(d.id);
      if (!existing) continue;
      if (d.escalationRevision > existing.escalationRevision) {
        map.set(d.id, {
          ...existing,
          escalationRevision: d.escalationRevision,
          ...(claimedRequestId ? { claimedRequestId } : { claimedRequestId: undefined }),
        });
      }
      return true;
    }
    const queued = p.queuedEntries.get(d.id);
    return Boolean(queued && queued.escalationRevision >= d.escalationRevision);
  };

  const markDeferredOverflow = (): void => {
    deferredOverflowed = true;
    p.onDeferredOverflow();
  };

  const routeTarget = (target: VerifiedParentAlert, now: number): void => {
    if (p.onlyParentSessionId !== undefined) {
      if (target.parentCoordinatorSessionId !== p.onlyParentSessionId) return;
    } else if (p.skipParentSessionIds?.has(target.parentCoordinatorSessionId)) {
      markDeferredOverflow();
      return;
    }
    if (p.onlyParentSessionId === undefined && deferredParentMatters.has(target.parentMatter.id)) {
      if (
        !trySetBoundedMapNoEvict(
          p.deferred,
          target.delegation.id,
          makeAlertEntry(target),
          MAX_DEFERRED_ENTRIES,
        )
      ) {
        markDeferredOverflow();
      }
      return;
    }
    if (
      !trySetBoundedMapNoEvict(
        p.pending,
        target.delegation.id,
        makeAlertEntry(target, { dueAt: now + p.debounceMs }),
        MAX_PENDING_ENTRIES,
      )
    ) {
      pendingOverflowed = true;
      p.onPendingOverflow();
      return;
    }
    loadedPendingIds.push(target.delegation.id);
  };

  const routeClaimedGroup = async (
    requestId: string,
    group: readonly MatterDelegation[],
  ): Promise<void> => {
    if (p.isStopping() || group.length === 0) return;
    const verified: VerifiedParentAlert[] = [];
    for (const d of group) {
      if (p.isStopping()) return;
      if (isTracked(d, requestId)) continue;
      const target = await resolveSingleHopParentTarget(cachedStore, d, { includeAlerted: true });
      if (target) verified.push(target);
    }
    if (verified.length === 0) return;
    if (p.onlyParentSessionId !== undefined) {
      if (!verified.every((v) => v.parentCoordinatorSessionId === p.onlyParentSessionId)) return;
    } else if (verified.some((v) => p.skipParentSessionIds?.has(v.parentCoordinatorSessionId))) {
      markDeferredOverflow();
      return;
    }
    const allDeferred =
      p.onlyParentSessionId === undefined &&
      verified.every((v) => deferredParentMatters.has(v.parentMatter.id));
    const keys = verified.map((v) => v.delegation.id);
    if (allDeferred) {
      if (!canFitBoundedKeys(p.deferred, keys, MAX_DEFERRED_ENTRIES)) {
        markDeferredOverflow();
        return;
      }
      for (const v of verified) {
        p.deferred.set(v.delegation.id, makeAlertEntry(v, { claimedRequestId: requestId }));
      }
      return;
    }
    if (!canFitBoundedKeys(p.pending, keys, MAX_PENDING_ENTRIES)) {
      pendingOverflowed = true;
      p.onPendingOverflow();
      return;
    }
    const dueAt = Date.now() + p.debounceMs;
    for (const v of verified) {
      p.pending.set(v.delegation.id, makeAlertEntry(v, { claimedRequestId: requestId, dueAt }));
      loadedPendingIds.push(v.delegation.id);
    }
  };

  const unalerted = await p.store.listUnalertedSystemEscalations();
  if (p.isStopping()) return { loadedPendingIds };
  const now = Date.now();
  for (const d of unalerted) {
    if (p.isStopping()) return { loadedPendingIds };
    if (isTracked(d)) continue;
    const target = await resolveSingleHopParentTarget(cachedStore, d);
    if (p.isStopping()) return { loadedPendingIds };
    if (!target) continue;
    routeTarget(target, now);
    const pendingFull = p.pending.size >= MAX_PENDING_ENTRIES && pendingOverflowed;
    const deferredFull =
      p.onlyParentSessionId !== undefined ||
      !hasDeferredTargets ||
      (p.deferred.size >= MAX_DEFERRED_ENTRIES && deferredOverflowed);
    if (pendingFull && deferredFull) break;
  }

  await recoverClaimedEscalationAlerts({
    store: p.store,
    host: p.host,
    isStopping: p.isStopping,
    onReleased: async (d) => {
      if (p.isStopping() || isTracked(d)) return;
      const target = await resolveSingleHopParentTarget(cachedStore, d);
      if (target) routeTarget(target, Date.now());
    },
    onReplayClaimed: (requestId, group) => routeClaimedGroup(requestId, group),
  });
  return { loadedPendingIds };
}

/**
 * Live reconciliation hook called when SendJournal settles an operation asynchronously.
 * Converges matching `claimed` parent escalation alerts without waiting for a restart.
 */
export async function reconcileEscalationAlertOperation(params: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  record: PluginOperationRecord;
  isStopping: () => boolean;
  onReleased: (delegation: MatterDelegation) => void;
}): Promise<void> {
  const { store, host, record, isStopping, onReleased } = params;
  if (isStopping() || !record.requestId) return;
  const claimedRows = await store.listClaimedEscalationAlerts();
  if (isStopping() || claimedRows.length === 0) return;
  const matched = claimedRows.filter(
    (d) => delegationEscalationAlertRequestId(d) === record.requestId,
  );
  if (matched.length === 0) return;
  await applyOperationOutcomeToClaimedGroup({
    store,
    host,
    requestId: record.requestId,
    group: matched,
    op: record,
    onReleased,
  });
}

/** Resolve, verify, and group a pending batch by parent coordinator (and claimed `requestId`). */
export async function resolveParentEscalationDeliveryGroups(p: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  entries: readonly PendingParentAlert[];
  sessionsById: ReadonlyMap<string, Session>;
  idleSeqBeforeList: ReadonlyMap<string, number>;
  trustedIdleBySession?: ReadonlyMap<string, number>;
  fromDeferred: boolean;
  isStopping: () => boolean;
  getIdleSeq: (sessionId: string) => number;
  hasBusySinceIdle: (sessionId: string, idleSeq: number) => boolean;
  getActivity: (sessionId: string) => Activity | undefined;
  deferEntry: (entry: PendingParentAlert, busyParentSessionId?: string) => void;
}): Promise<{ readyByGroup: Map<string, ParentEscalationDispatchGroup>; progressed: boolean }> {
  const cachedTargetStore = createCachedParentTargetStore(p.store);
  const readyByGroup = new Map<string, ParentEscalationDispatchGroup>();
  let progressed = false;

  for (const entry of p.entries) {
    if (p.isStopping()) break;
    const latest = await p.store.getDelegation(entry.delegationId);
    if (p.isStopping()) break;
    if (!latest) {
      if (p.fromDeferred) progressed = true;
      continue;
    }
    if (
      entry.claimedRequestId &&
      (delegationEscalationAlertedRevision(latest) !== latest.escalationRevision ||
        delegationEscalationAlertState(latest) !== 'claimed' ||
        delegationEscalationAlertRequestId(latest) !== entry.claimedRequestId)
    ) {
      if (p.fromDeferred) progressed = true;
      continue;
    }
    const target = await resolveSingleHopParentTarget(
      cachedTargetStore,
      latest,
      entry.claimedRequestId ? { includeAlerted: true } : undefined,
    );
    if (p.isStopping()) break;
    if (!target) {
      if (p.fromDeferred) progressed = true;
      continue;
    }

    const parentCoordId = target.parentCoordinatorSessionId;
    const liveCoord = p.sessionsById.get(parentCoordId);
    if (!isParentCoordinatorSessionLive(liveCoord)) {
      p.host.log('warn', 'pier.matters.parent_escalation_coordinator_unavailable', {
        delegationId: latest.id,
        matterId: latest.matterId,
        parentMatterId: target.parentMatter.id,
        parentCoordinatorSessionId: parentCoordId,
        reason: !liveCoord
          ? 'missing_in_catalog'
          : liveCoord.archived === true
            ? 'archived'
            : 'hidden',
      });
      continue;
    }

    const seqBefore = p.idleSeqBeforeList.get(parentCoordId) ?? 0;
    const currentIdleSeq = p.getIdleSeq(parentCoordId);
    const trustedIdleSeq = p.trustedIdleBySession?.get(parentCoordId);
    const trustLiveIdle =
      ((trustedIdleSeq !== undefined && currentIdleSeq >= trustedIdleSeq) ||
        currentIdleSeq !== seqBefore) &&
      !p.hasBusySinceIdle(parentCoordId, currentIdleSeq);
    const cachedActivity = p.getActivity(parentCoordId);
    const coordBusy = trustLiveIdle
      ? isSupervisorBusy(cachedActivity)
      : isSupervisorBusy(cachedActivity) || isSupervisorBusy(liveCoord!.activity);
    if (coordBusy) {
      p.deferEntry(
        makeAlertEntry(target, { claimedRequestId: entry.claimedRequestId }),
        parentCoordId,
      );
      continue;
    }

    const groupKey = entry.claimedRequestId
      ? `claimed:${parentCoordId}:${entry.claimedRequestId}`
      : `new:${parentCoordId}`;
    const bucket = readyByGroup.get(groupKey);
    if (bucket) bucket.items.push(target);
    else {
      readyByGroup.set(groupKey, {
        parentCoordId,
        ...(entry.claimedRequestId && { claimedRequestId: entry.claimedRequestId }),
        items: [target],
      });
    }
  }

  return { readyByGroup, progressed };
}
