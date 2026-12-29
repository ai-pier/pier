import {
  briefingLimits,
  createDefaultBriefingCoordinator,
  parseDirectTargetSessionId,
  type BriefingCoordinator,
  type BriefingTriageQueueEntry,
} from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';
import type { StaleDispatchReconcileResult } from './triage-queue.ts';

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
  reconcileStaleDispatch?: (info: {
    ownerId: string;
    coordinatorId: string;
    batchId: string;
    dispatchRequestId: string;
    entries: readonly BriefingTriageQueueEntry[];
  }) => Promise<StaleDispatchReconcileResult>;
}): Promise<void> {
  const { store, nowIso, reconcileStaleDispatch } = input;
  if (reconcileStaleDispatch) {
    const staleEntries = await store.listStaleProcessingEntries();
    const byBatch = new Map<string, BriefingTriageQueueEntry[]>();
    for (const entry of staleEntries) {
      if (!entry.batchId || !entry.dispatchRequestId) continue;
      const groupKey = `${entry.ownerId}::${entry.coordinatorId}::${entry.batchId}`;
      const list = byBatch.get(groupKey) ?? [];
      list.push(entry);
      byBatch.set(groupKey, list);
    }

    for (const entries of byBatch.values()) {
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
        verdict = 'already_sent_uncertain';
      }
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
