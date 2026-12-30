import {
  briefingLimits,
  createDefaultBriefingCoordinator,
  createDefaultQueueSnapshot,
  parseDirectTargetSessionId,
  type BriefingCoordinator,
  type BriefingQueueSnapshot,
  type BriefingTriageQueueEntry,
} from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';
import type { StaleDispatchReconcileResult } from './triage-queue.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;

export function computeTriageFlushDelayMs(
  counts: { queued: number; earliestAvailableAt?: string; oldestEnqueuedAt?: string },
  coord: Pick<BriefingCoordinator, 'maxBatchSize' | 'debounceSeconds' | 'maxWaitSeconds'>,
  nowMs: number,
): number {
  const earliestAvailableMs = counts.earliestAvailableAt
    ? Date.parse(counts.earliestAvailableAt)
    : nowMs;
  const backoffFloorMs = Number.isFinite(earliestAvailableMs)
    ? Math.max(nowMs, earliestAvailableMs)
    : nowMs;

  let targetMs: number;
  if (counts.queued >= coord.maxBatchSize) {
    targetMs = backoffFloorMs;
  } else {
    const debounceDeadline = nowMs + Math.max(0, coord.debounceSeconds) * 1000;
    const oldestMs = counts.oldestEnqueuedAt ? Date.parse(counts.oldestEnqueuedAt) : nowMs;
    const maxWaitDeadline =
      (Number.isFinite(oldestMs) ? oldestMs : nowMs) + Math.max(1, coord.maxWaitSeconds) * 1000;
    targetMs = Math.max(backoffFloorMs, Math.min(debounceDeadline, maxWaitDeadline));
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(0, targetMs - nowMs));
}

export function buildTriageQueueSnapshot(input: {
  coordinator: BriefingCoordinator | undefined;
  counts: { queued: number; processing: number; failed: number };
  isInFlight: boolean;
  nextFlushAtMs?: number;
  lastBatch?: { batchId: string; lastError?: string };
}): BriefingQueueSnapshot {
  const { coordinator, counts, isInFlight, nextFlushAtMs, lastBatch } = input;
  const base = createDefaultQueueSnapshot(coordinator);

  let state: BriefingQueueSnapshot['state'] = 'idle';
  let scopeError: string | undefined;
  if (coordinator?.scopeCorrupted) {
    state = 'error';
    scopeError =
      'coordinator_scope_corrupted: 总控作用域配置（scope_json）已损坏，已 fail-closed 阻断自动派发，请重新保存作用域。';
  } else if (!coordinator || !coordinator.coordinatorSessionId) {
    state = 'unbound';
  } else if (isInFlight || counts.processing > 0) {
    state = 'triaging';
  } else if (counts.queued > 0) {
    state = 'debouncing';
  } else if (counts.failed > 0 || coordinator.lastDigestStatus === 'error') {
    state = 'error';
  }

  return {
    ...base,
    state,
    queuedCount: counts.queued,
    processingCount: Math.max(counts.processing, isInFlight ? 1 : 0),
    failedCount: counts.failed,
    ...(nextFlushAtMs !== undefined && { nextFlushAt: new Date(nextFlushAtMs).toISOString() }),
    ...(lastBatch?.batchId && { lastBatchId: lastBatch.batchId }),
    ...(scopeError
      ? { lastError: scopeError }
      : lastBatch?.lastError
        ? { lastError: lastBatch.lastError }
        : coordinator?.lastDigestError
          ? { lastError: coordinator.lastDigestError }
          : {}),
  };
}

/**
 * Resolves execution target configuration for either a persisted Coordinator instance
 * or a direct rule-override target session (`session:<sessionId>`).
 */
export async function resolveTriageExecutionCoordinator(
  store: BriefingStoreLike,
  ownerId: string,
  coordinatorId: string,
  now: () => number,
): Promise<BriefingCoordinator | undefined> {
  if (!coordinatorId) return undefined;
  const directSessionId = parseDirectTargetSessionId(coordinatorId);
  if (directSessionId) {
    const prefs = await store.getOwnerPrefs(ownerId);
    const base =
      (prefs.defaultCoordinatorId
        ? await store.getCoordinator(ownerId, prefs.defaultCoordinatorId)
        : undefined) ??
      (await store.listCoordinators(ownerId))[0] ??
      createDefaultBriefingCoordinator({
        id: coordinatorId,
        ownerId,
        name: '定向处理会话',
        nowIso: new Date(now()).toISOString(),
      });
    return {
      ...base,
      id: coordinatorId,
      name: base.name || '定向处理会话',
      enabled: true,
      deterministicOnly: false,
      coordinatorSessionId: directSessionId,
    };
  }
  return store.getCoordinator(ownerId, coordinatorId);
}

export async function recoverStaleTriageQueueEntries(input: {
  store: BriefingStoreLike;
  nowIso: string;
  isClosed?: () => boolean;
  reconcileStaleDispatch?: (info: {
    ownerId: string;
    coordinatorId: string;
    batchId: string;
    dispatchRequestId: string;
    entries: readonly BriefingTriageQueueEntry[];
  }) => Promise<StaleDispatchReconcileResult>;
}): Promise<void> {
  const { store, nowIso, isClosed, reconcileStaleDispatch } = input;
  if (isClosed?.()) return;
  if (reconcileStaleDispatch) {
    const staleEntries = await store.listStaleProcessingEntries();
    if (isClosed?.()) return;
    const byBatch = new Map<string, BriefingTriageQueueEntry[]>();
    for (const entry of staleEntries) {
      if (!entry.batchId || !entry.dispatchRequestId) continue;
      const groupKey = `${entry.ownerId}::${entry.coordinatorId}::${entry.batchId}`;
      const list = byBatch.get(groupKey) ?? [];
      list.push(entry);
      byBatch.set(groupKey, list);
    }

    for (const entries of byBatch.values()) {
      if (isClosed?.()) return;
      const first = entries[0]!;
      let verdict: StaleDispatchReconcileResult = 'not_sent';
      try {
        verdict = await reconcileStaleDispatch({
          ownerId: first.ownerId,
          coordinatorId: first.coordinatorId,
          batchId: first.batchId!,
          dispatchRequestId: first.dispatchRequestId!,
          entries,
        });
      } catch (err) {
        console.warn(
          `[pier.briefing] Stale dispatch reconciliation error for batch=${first.batchId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (isClosed?.()) return;
        verdict = 'already_sent_uncertain';
      }
      if (isClosed?.()) return;
      if (verdict === 'already_applied') {
        await store.completeTriageBatch(
          first.ownerId,
          first.coordinatorId,
          entries.map((e) => e.id),
          nowIso,
        );
      } else if (verdict === 'already_sent_uncertain' || verdict === 'reconciliation_unavailable') {
        const msg =
          verdict === 'reconciliation_unavailable'
            ? 'dispatch_reconciliation_unavailable: 宿主缺少操作对账能力，重启恢复已暂停自动重发，请核对目标会话后手动重试。'
            : '重启前该批次已派发至目标会话，为防止重复发送已暂停自动重发，请核对目标会话或点击重试。';
        await store.requeueOrFailTriageBatch(
          first.ownerId,
          first.coordinatorId,
          entries.map((e) => e.id),
          msg,
          0,
          nowIso,
          nowIso,
        );
        for (const entry of entries) {
          await store.updateItemTriage(first.ownerId, entry.itemId, {
            triageStatus: 'failed',
            triageError: msg,
            onlyIfActive: true,
          });
        }
      }
    }
  }

  if (isClosed?.()) return;
  const recovered = await store.recoverStaleProcessingTriage(
    briefingLimits.maxTriageAttempts,
    nowIso,
  );
  for (const failed of recovered.failedItemIds) {
    await store.updateItemTriage(failed.ownerId, failed.itemId, {
      triageStatus: 'failed',
      triageError: '重启恢复后超过最大重试次数，请点击重试分拣。',
      onlyIfActive: true,
    });
  }
}

export const TRIAGE_QUEUE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const TRIAGE_QUEUE_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export async function pruneCompletedTriageQueueIfDue(options: {
  store: BriefingStoreLike;
  nowMs: number;
  lastPruneAtMs: number;
  force?: boolean;
}): Promise<{ pruned: boolean; nextLastPruneAtMs: number }> {
  const { store, nowMs, lastPruneAtMs, force = false } = options;
  if (!force && lastPruneAtMs > 0 && nowMs - lastPruneAtMs < TRIAGE_QUEUE_PRUNE_INTERVAL_MS) {
    return { pruned: false, nextLastPruneAtMs: lastPruneAtMs };
  }
  await store.pruneCompletedTriageQueue(new Date(nowMs - TRIAGE_QUEUE_RETENTION_MS).toISOString());
  return { pruned: true, nextLastPruneAtMs: nowMs };
}
