import { randomUUID } from 'node:crypto';
import {
  briefingLimits,
  GLOBAL_COORDINATOR_ID,
  matchesCoordinatorScope,
  parseDirectTargetSessionId,
  type BriefingCoordinator,
  type BriefingItem,
  type BriefingQueueSnapshot,
  type BriefingTriageQueueEntry,
} from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';
import {
  buildTriageQueueSnapshot,
  computeTriageFlushDelayMs,
  pruneCompletedTriageQueueIfDue,
  recoverStaleTriageQueueEntries,
  resolveTriageExecutionCoordinator,
} from './triage-queue-recovery.ts';

const RETRY_BACKOFF_MS = [5_000, 15_000, 30_000] as const;
const CLOSED_BATCH_RESULT = { claimed: 0, ok: false, error: 'Triage queue is closed.' } as const;

export interface TriageBatchExecutionContext {
  ownerId: string;
  coordinator: BriefingCoordinator;
  batchId: string;
  dispatchRequestId: string;
  queueEntries: readonly BriefingTriageQueueEntry[];
  items: readonly BriefingItem[];
  onBlockedItems?(itemIds: readonly string[], reason: string): Promise<void>;
}

export interface TriageBatchExecutionResult {
  ok: boolean;
  terminalBlocked?: boolean;
  blockedItemIds?: string[];
  blockedError?: string;
  error?: string;
  errorCode?: string;
}

export type StaleDispatchReconcileResult =
  | 'not_sent'
  | 'already_applied'
  | 'already_sent_uncertain'
  | 'reconciliation_unavailable';

export interface TriageQueueRunnerCallbacks {
  executeBatch(ctx: TriageBatchExecutionContext): Promise<TriageBatchExecutionResult>;
  reconcileBeforeDispatch?(ownerId: string, coordinatorId: string): Promise<unknown>;
  reconcileStaleDispatch?(info: {
    ownerId: string;
    coordinatorId: string;
    batchId: string;
    dispatchRequestId: string;
    entries: readonly BriefingTriageQueueEntry[];
  }): Promise<StaleDispatchReconcileResult>;
  onQueueStateChanged?(ownerId: string, coordinatorId: string): void;
  onError?(ownerId: string, coordinatorId: string, error: unknown): void;
}

/**
 * Persistent single-flight FIFO triage queue with debounce + maxWait + maxBatchSize batching:
 * - Zero idle timers when queue is empty.
 * - Strictly 1 in-flight triage batch per (ownerId, routeId) — works for both Coordinator
 *   instances and direct rule `targetSessionId` routes (`session:<id>`).
 * - Recovers stale `processing` rows on startup with bounded attempts.
 * - Automatically skips items already resolved by human reply before sending to target session.
 */
export class TriageQueueRunner {
  private readonly store: BriefingStoreLike;
  private readonly callbacks: TriageQueueRunnerCallbacks;
  private readonly now: () => number;
  private readonly timers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; fireAtMs: number }
  >();
  private readonly inFlight = new Set<string>();
  private readonly inFlightTasks = new Set<Promise<unknown>>();
  private readonly recheckAfterFinish = new Set<string>();
  private readonly lastBatchByKey = new Map<string, { batchId: string; lastError?: string }>();
  private lastPruneAtMs = 0;
  private closed = false;

  constructor(
    store: BriefingStoreLike,
    callbacks: TriageQueueRunnerCallbacks,
    now: () => number = Date.now,
  ) {
    this.store = store;
    this.callbacks = callbacks;
    this.now = now;
  }

  private key(ownerId: string, coordinatorId: string): string {
    return `${ownerId}::${coordinatorId}`;
  }

  resolveExecutionCoordinator(
    ownerId: string,
    coordinatorId: string,
  ): Promise<BriefingCoordinator | undefined> {
    return resolveTriageExecutionCoordinator(this.store, ownerId, coordinatorId, this.now);
  }

  private track<T>(fn: () => Promise<T>): Promise<T> {
    const task = fn();
    this.inFlightTasks.add(task);
    task.then(
      () => this.inFlightTasks.delete(task),
      () => this.inFlightTasks.delete(task),
    );
    return task;
  }

  private async maybePruneCompletedQueue(force = false): Promise<void> {
    if (this.closed) return;
    const res = await pruneCompletedTriageQueueIfDue({
      store: this.store,
      nowMs: this.now(),
      lastPruneAtMs: this.lastPruneAtMs,
      force,
    });
    this.lastPruneAtMs = res.nextLastPruneAtMs;
  }

  async start(): Promise<void> {
    if (this.closed) return;
    await this.track(async () => {
      if (this.closed) return;
      const nowIso = new Date(this.now()).toISOString();
      await recoverStaleTriageQueueEntries({
        store: this.store,
        nowIso,
        isClosed: () => this.closed,
        reconcileStaleDispatch: this.callbacks.reconcileStaleDispatch,
      });
      if (this.closed) return;
      await this.maybePruneCompletedQueue(true);
      if (this.closed) return;
      const distinct = await this.store.listDistinctQueuedCoordinators();
      if (this.closed) return;
      for (const { ownerId, coordinatorId } of distinct) {
        if (this.closed) return;
        await this.scheduleCoordinator(ownerId, coordinatorId);
      }
    });
  }

  stop(): void {
    this.closed = true;
    for (const entry of this.timers.values()) clearTimeout(entry.timer);
    this.timers.clear();
    this.recheckAfterFinish.clear();
  }

  async drain(): Promise<void> {
    while (this.inFlightTasks.size > 0) {
      await Promise.allSettled([...this.inFlightTasks]);
    }
  }

  cancelCoordinator(ownerId: string, coordinatorId: string): void {
    const k = this.key(ownerId, coordinatorId);
    const existing = this.timers.get(k);
    if (existing) {
      clearTimeout(existing.timer);
      this.timers.delete(k);
    }
  }

  async notifyEnqueued(ownerId: string, coordinatorId: string): Promise<void> {
    if (this.closed) return;
    await this.scheduleCoordinator(ownerId, coordinatorId);
  }

  async flushNow(
    ownerId: string,
    coordinatorId: string,
  ): Promise<{ started: boolean; ok: boolean; error?: string }> {
    if (this.closed) return { started: false, ok: false, error: 'Triage queue is closed.' };
    const k = this.key(ownerId, coordinatorId);
    this.cancelCoordinator(ownerId, coordinatorId);
    if (this.inFlight.has(k)) {
      this.recheckAfterFinish.add(k);
      return { started: false, ok: true };
    }
    const result = await this.drainOneBatch(ownerId, coordinatorId, true);
    return {
      started: result.claimed > 0,
      ok: result.ok,
      ...(result.error && { error: result.error }),
    };
  }

  async getSnapshot(
    ownerId: string,
    coordinator: BriefingCoordinator | undefined,
  ): Promise<BriefingQueueSnapshot> {
    const coordId = coordinator?.id ?? GLOBAL_COORDINATOR_ID;
    const counts = await this.store.getTriageQueueCounts(ownerId, coordId);
    const k = this.key(ownerId, coordId);
    return buildTriageQueueSnapshot({
      coordinator,
      counts,
      isInFlight: this.inFlight.has(k),
      nextFlushAtMs: this.timers.get(k)?.fireAtMs,
      lastBatch: this.lastBatchByKey.get(k),
    });
  }

  async scheduleCoordinator(ownerId: string, coordinatorId: string): Promise<void> {
    if (this.closed) return;
    await this.track(async () => {
      if (this.closed) return;
      const k = this.key(ownerId, coordinatorId);
      if (this.inFlight.has(k)) {
        this.recheckAfterFinish.add(k);
        return;
      }
      if (!coordinatorId) return;
      const coord = await this.resolveExecutionCoordinator(ownerId, coordinatorId);
      if (this.closed) return;
      if (
        !coord ||
        coord.scopeCorrupted ||
        !coord.enabled ||
        coord.deterministicOnly ||
        !coord.coordinatorSessionId
      ) {
        this.cancelCoordinator(ownerId, coordinatorId);
        return;
      }

      const counts = await this.store.getTriageQueueCounts(ownerId, coordinatorId);
      if (this.closed) return;
      if (counts.queued === 0) {
        this.cancelCoordinator(ownerId, coordinatorId);
        return;
      }

      const nowMs = this.now();
      const delayMs = computeTriageFlushDelayMs(counts, coord, nowMs);
      this.cancelCoordinator(ownerId, coordinatorId);
      if (this.closed) return;

      const fireAtMs = nowMs + delayMs;
      const timer = setTimeout(() => {
        this.timers.delete(k);
        if (this.closed) return;
        void this.drainOneBatch(ownerId, coordinatorId, false).catch((err) => {
          this.callbacks.onError?.(ownerId, coordinatorId, err);
        });
      }, delayMs);
      timer.unref?.();
      this.timers.set(k, { timer, fireAtMs });
    });
  }

  private async markActiveItemsTriage(
    ownerId: string,
    itemIds: readonly string[],
    triageStatus: 'queued' | 'triaging' | 'failed',
    triageError: string | null,
  ): Promise<void> {
    for (const itemId of itemIds) {
      await this.store.updateItemTriage(ownerId, itemId, {
        triageStatus,
        triageError,
        onlyIfActive: true,
      });
    }
  }

  private drainOneBatch(
    ownerId: string,
    coordinatorId: string,
    isManualFlush: boolean,
  ): Promise<{ claimed: number; ok: boolean; error?: string }> {
    const k = this.key(ownerId, coordinatorId);
    if (this.closed || this.inFlight.has(k)) return Promise.resolve({ claimed: 0, ok: true });
    if (!coordinatorId) {
      return Promise.resolve({ claimed: 0, ok: false, error: 'Target session not configured.' });
    }

    // Acquire single-flight lock synchronously BEFORE the first await to eliminate races.
    this.inFlight.add(k);
    return this.track(async () => {
      try {
        const isDirectRoute = Boolean(parseDirectTargetSessionId(coordinatorId));
        const coord = await this.resolveExecutionCoordinator(ownerId, coordinatorId);
        if (this.closed) return { ...CLOSED_BATCH_RESULT };
        if (
          !coord ||
          coord.scopeCorrupted ||
          !coord.enabled ||
          coord.deterministicOnly ||
          !coord.coordinatorSessionId
        ) {
          return {
            claimed: 0,
            ok: false,
            error: coord?.scopeCorrupted
              ? 'coordinator_scope_corrupted: 总控作用域配置已损坏，已 fail-closed 阻断派发。'
              : 'Target triage session is not configured or disabled.',
          };
        }

        if (this.callbacks.reconcileBeforeDispatch) {
          try {
            await this.callbacks.reconcileBeforeDispatch(ownerId, coordinatorId);
          } catch (err) {
            this.callbacks.onError?.(ownerId, coordinatorId, err);
          }
          if (this.closed) return { ...CLOSED_BATCH_RESULT };
        }

        const nowIso = new Date(this.now()).toISOString();
        const batchId = `triage-${randomUUID()}`;
        const dispatchRequestId = `briefing-${batchId}`;
        const claimed = await this.store.claimTriageBatch(
          ownerId,
          coordinatorId,
          batchId,
          dispatchRequestId,
          coord.maxBatchSize,
          nowIso,
          { ignoreAvailableAt: isManualFlush },
        );
        if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: claimed.length };
        if (claimed.length === 0) return { claimed: 0, ok: true };

        // Pre-dispatch authoritative check: re-read latest persisted coordinator config so
        // narrowing scope, corruption, or deletion after enqueue can NEVER leak out-of-scope items.
        const freshCoord = isDirectRoute
          ? coord
          : await this.store.getCoordinator(ownerId, coordinatorId);
        if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: claimed.length };
        if (!freshCoord || freshCoord.scopeCorrupted) {
          const blockReason = freshCoord?.scopeCorrupted
            ? 'coordinator_scope_corrupted'
            : 'coordinator_deleted';
          await this.store.requeueOrFailTriageBatch(
            ownerId,
            coordinatorId,
            claimed.map((e) => e.id),
            blockReason,
            0,
            nowIso,
            nowIso,
          );
          await this.markActiveItemsTriage(
            ownerId,
            claimed.map((e) => e.itemId),
            'failed',
            blockReason,
          );
          if (!this.closed) this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
          return { claimed: claimed.length, ok: false, error: blockReason };
        }

        const activeEntries: BriefingTriageQueueEntry[] = [];
        const activeItems: BriefingItem[] = [];
        const skippedQueueIds: string[] = [];
        const scopeMismatchQueueIds: string[] = [];
        const scopeMismatchItemIds: string[] = [];

        for (const entry of claimed) {
          if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: claimed.length };
          const item = await this.store.getItem(ownerId, entry.itemId);
          if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: claimed.length };
          if (!item || item.status !== 'open') {
            skippedQueueIds.push(entry.id);
            continue;
          }
          if (!isDirectRoute) {
            const rawAncestors = item.metadata?.ancestorGroupIds;
            const ancestorGroupIds = Array.isArray(rawAncestors)
              ? rawAncestors.filter((v): v is string => typeof v === 'string')
              : undefined;
            const allowed = matchesCoordinatorScope(freshCoord.scope, {
              ...(item.groupId ? { groupId: item.groupId } : {}),
              ...(ancestorGroupIds?.length ? { ancestorGroupIds } : {}),
            });
            if (!allowed) {
              scopeMismatchQueueIds.push(entry.id);
              scopeMismatchItemIds.push(item.id);
              continue;
            }
          }
          activeEntries.push(entry);
          activeItems.push(item);
        }

        if (skippedQueueIds.length > 0) {
          if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: claimed.length };
          await this.store.completeTriageBatch(
            ownerId,
            coordinatorId,
            skippedQueueIds,
            nowIso,
            'skipped',
          );
        }
        if (scopeMismatchQueueIds.length > 0) {
          if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: claimed.length };
          await this.store.requeueOrFailTriageBatch(
            ownerId,
            coordinatorId,
            scopeMismatchQueueIds,
            'coordinator_scope_mismatch',
            0,
            nowIso,
            nowIso,
          );
          await this.markActiveItemsTriage(
            ownerId,
            scopeMismatchItemIds,
            'failed',
            'coordinator_scope_mismatch',
          );
        }

        if (activeEntries.length === 0) {
          if (!this.closed) this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
          return {
            claimed: claimed.length,
            ok: scopeMismatchQueueIds.length === 0,
            ...(scopeMismatchQueueIds.length > 0 && { error: 'coordinator_scope_mismatch' }),
          };
        }

        if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: claimed.length };
        await this.markActiveItemsTriage(
          ownerId,
          activeItems.map((i) => i.id),
          'triaging',
          null,
        );
        if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: claimed.length };
        this.lastBatchByKey.set(k, { batchId });
        this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);

        const terminatedEarlyIds = new Set<string>();
        const terminateBlockedEntries = async (
          itemIds: readonly string[],
          reason: string,
          ts: string,
        ): Promise<void> => {
          if (this.closed) return;
          const toFail = activeEntries.filter(
            (e) => itemIds.includes(e.itemId) && !terminatedEarlyIds.has(e.id),
          );
          if (toFail.length === 0) return;
          await this.store.requeueOrFailTriageBatch(
            ownerId,
            coordinatorId,
            toFail.map((e) => e.id),
            reason,
            0,
            ts,
            ts,
          );
          for (const entry of toFail) terminatedEarlyIds.add(entry.id);
          await this.markActiveItemsTriage(
            ownerId,
            toFail.map((e) => e.itemId),
            'failed',
            reason,
          );
          if (!this.closed) this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
        };

        let execResult: TriageBatchExecutionResult;
        try {
          execResult = await this.callbacks.executeBatch({
            ownerId,
            coordinator: freshCoord,
            batchId,
            dispatchRequestId,
            queueEntries: activeEntries,
            items: activeItems,
            onBlockedItems: (itemIds, reason) =>
              terminateBlockedEntries(itemIds, reason, new Date(this.now()).toISOString()),
          });
        } catch (err) {
          this.callbacks.onError?.(ownerId, coordinatorId, err);
          execResult = {
            ok: false,
            error: err instanceof Error ? err.message : '目标会话分拣执行异常，请稍后重试。',
            errorCode: 'triage_execution_exception',
          };
        }
        if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: activeEntries.length };

        const finishedIso = new Date(this.now()).toISOString();
        const blockedSet = new Set(execResult.blockedItemIds ?? []);
        const remainingEntries = activeEntries.filter(
          (e) => !blockedSet.has(e.itemId) && !terminatedEarlyIds.has(e.id),
        );

        if (blockedSet.size > 0) {
          const blockErr =
            execResult.blockedError || execResult.error || 'coordinator_scope_mismatch';
          await terminateBlockedEntries([...blockedSet], blockErr, finishedIso);
          if (this.closed) return { ...CLOSED_BATCH_RESULT, claimed: activeEntries.length };
        }

        if (execResult.terminalBlocked) {
          const termErr = execResult.errorCode || execResult.error || 'coordinator_scope_mismatch';
          if (remainingEntries.length > 0) {
            await this.store.requeueOrFailTriageBatch(
              ownerId,
              coordinatorId,
              remainingEntries.map((e) => e.id),
              termErr,
              0,
              finishedIso,
              finishedIso,
            );
            await this.markActiveItemsTriage(
              ownerId,
              remainingEntries.map((e) => e.itemId),
              'failed',
              termErr,
            );
          }
          this.lastBatchByKey.set(k, { batchId, lastError: termErr });
          if (!this.closed) this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
          return { claimed: activeEntries.length, ok: false, error: termErr };
        }

        if (execResult.ok) {
          if (remainingEntries.length > 0) {
            await this.store.completeTriageBatch(
              ownerId,
              coordinatorId,
              remainingEntries.map((e) => e.id),
              finishedIso,
            );
          }
          await this.maybePruneCompletedQueue(false).catch((err) => {
            this.callbacks.onError?.(ownerId, coordinatorId, err);
          });
          this.lastBatchByKey.set(k, { batchId });
          if (!this.closed) this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
          return { claimed: activeEntries.length, ok: true };
        }

        const errMsg = execResult.error || '目标会话分拣失败，请稍后重试。';
        if (remainingEntries.length === 0) {
          this.lastBatchByKey.set(k, { batchId, lastError: errMsg });
          if (!this.closed) this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
          return { claimed: activeEntries.length, ok: false, error: errMsg };
        }
        const maxAttemptsSeen = Math.max(...remainingEntries.map((e) => e.attempts));
        const backoffMs =
          RETRY_BACKOFF_MS[
            Math.min(Math.max(0, maxAttemptsSeen - 1), RETRY_BACKOFF_MS.length - 1)
          ]!;
        const nextAvailableAt = new Date(this.now() + backoffMs).toISOString();
        const outcome = await this.store.requeueOrFailTriageBatch(
          ownerId,
          coordinatorId,
          remainingEntries.map((e) => e.id),
          errMsg,
          briefingLimits.maxTriageAttempts,
          nextAvailableAt,
          finishedIso,
        );
        await this.markActiveItemsTriage(ownerId, outcome.requeued, 'queued', errMsg);
        await this.markActiveItemsTriage(ownerId, outcome.failed, 'failed', errMsg);
        this.lastBatchByKey.set(k, { batchId, lastError: errMsg });
        if (!this.closed) this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
        return { claimed: activeEntries.length, ok: false, error: errMsg };
      } finally {
        this.inFlight.delete(k);
        const shouldRecheck = this.recheckAfterFinish.delete(k);
        if (!this.closed) {
          const remaining = await this.store.getTriageQueueCounts(ownerId, coordinatorId);
          if (!this.closed && (remaining.queued > 0 || shouldRecheck)) {
            await this.scheduleCoordinator(ownerId, coordinatorId);
          }
        }
      }
    });
  }

  activeTimerCount(): number {
    return this.timers.size;
  }

  isInFlight(ownerId: string, coordinatorId: string): boolean {
    return this.inFlight.has(this.key(ownerId, coordinatorId));
  }
}
