import { randomUUID } from 'node:crypto';
import {
  briefingLimits,
  createDefaultBriefingCoordinator,
  createDefaultQueueSnapshot,
  GLOBAL_COORDINATOR_ID,
  parseDirectTargetSessionId,
  type BriefingCoordinator,
  type BriefingItem,
  type BriefingQueueSnapshot,
  type BriefingTriageQueueEntry,
} from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;
const RETRY_BACKOFF_MS = [5_000, 15_000, 30_000] as const;

export interface TriageBatchExecutionContext {
  ownerId: string;
  coordinator: BriefingCoordinator;
  batchId: string;
  queueEntries: readonly BriefingTriageQueueEntry[];
  items: readonly BriefingItem[];
}

export interface TriageBatchExecutionResult {
  ok: boolean;
  error?: string;
  errorCode?: string;
}

export interface TriageQueueRunnerCallbacks {
  executeBatch(ctx: TriageBatchExecutionContext): Promise<TriageBatchExecutionResult>;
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
  private readonly recheckAfterFinish = new Set<string>();
  private readonly lastBatchByKey = new Map<string, { batchId: string; lastError?: string }>();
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

  /**
   * Resolves execution target configuration for either a persisted Coordinator instance
   * or a direct rule-override target session (`session:<sessionId>`).
   */
  async resolveExecutionCoordinator(
    ownerId: string,
    coordinatorId: string,
  ): Promise<BriefingCoordinator | undefined> {
    if (!coordinatorId) return undefined;
    const directSessionId = parseDirectTargetSessionId(coordinatorId);
    if (directSessionId) {
      const prefs = await this.store.getOwnerPrefs(ownerId);
      const base =
        (prefs.defaultCoordinatorId
          ? await this.store.getCoordinator(ownerId, prefs.defaultCoordinatorId)
          : undefined) ??
        (await this.store.listCoordinators(ownerId))[0] ??
        createDefaultBriefingCoordinator({
          id: coordinatorId,
          ownerId,
          name: '定向处理会话',
          nowIso: new Date(this.now()).toISOString(),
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
    return this.store.getCoordinator(ownerId, coordinatorId);
  }

  async start(): Promise<void> {
    if (this.closed) return;
    const nowIso = new Date(this.now()).toISOString();
    const recovered = await this.store.recoverStaleProcessingTriage(
      briefingLimits.maxTriageAttempts,
      nowIso,
    );
    for (const failed of recovered.failedItemIds) {
      await this.store.updateItemTriage(failed.ownerId, failed.itemId, {
        triageStatus: 'failed',
        triageError: '重启恢复后超过最大重试次数，请点击重试分拣。',
      });
    }
    const distinct = await this.store.listDistinctQueuedCoordinators();
    for (const { ownerId, coordinatorId } of distinct) {
      await this.scheduleCoordinator(ownerId, coordinatorId);
    }
  }

  stop(): void {
    this.closed = true;
    for (const entry of this.timers.values()) clearTimeout(entry.timer);
    this.timers.clear();
    this.recheckAfterFinish.clear();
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
    const result = await this.drainOneBatch(ownerId, coordinatorId);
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
    const timer = this.timers.get(k);
    const last = this.lastBatchByKey.get(k);
    const base = createDefaultQueueSnapshot(coordinator);

    let state: BriefingQueueSnapshot['state'] = 'idle';
    if (!coordinator || !coordinator.coordinatorSessionId) {
      state = 'unbound';
    } else if (this.inFlight.has(k) || counts.processing > 0) {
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
      processingCount: Math.max(counts.processing, this.inFlight.has(k) ? 1 : 0),
      failedCount: counts.failed,
      ...(timer && { nextFlushAt: new Date(timer.fireAtMs).toISOString() }),
      ...(last?.batchId && { lastBatchId: last.batchId }),
      ...(last?.lastError
        ? { lastError: last.lastError }
        : coordinator?.lastDigestError
          ? { lastError: coordinator.lastDigestError }
          : {}),
    };
  }

  async scheduleCoordinator(ownerId: string, coordinatorId: string): Promise<void> {
    if (this.closed) return;
    const k = this.key(ownerId, coordinatorId);
    if (this.inFlight.has(k)) {
      this.recheckAfterFinish.add(k);
      return;
    }

    if (!coordinatorId) return;
    const coord = await this.resolveExecutionCoordinator(ownerId, coordinatorId);
    if (!coord || !coord.enabled || coord.deterministicOnly || !coord.coordinatorSessionId) {
      this.cancelCoordinator(ownerId, coordinatorId);
      return;
    }

    const counts = await this.store.getTriageQueueCounts(ownerId, coordinatorId);
    if (counts.queued === 0) {
      this.cancelCoordinator(ownerId, coordinatorId);
      return;
    }

    const nowMs = this.now();
    let targetMs: number;
    if (counts.queued >= coord.maxBatchSize) {
      targetMs = nowMs;
    } else {
      const debounceDeadline = nowMs + Math.max(0, coord.debounceSeconds) * 1000;
      const oldestMs = counts.oldestEnqueuedAt ? Date.parse(counts.oldestEnqueuedAt) : nowMs;
      const maxWaitDeadline =
        (Number.isFinite(oldestMs) ? oldestMs : nowMs) + Math.max(1, coord.maxWaitSeconds) * 1000;
      const availableMs = counts.earliestAvailableAt
        ? Date.parse(counts.earliestAvailableAt)
        : nowMs;
      const effectiveDebounce = Math.max(
        debounceDeadline,
        Number.isFinite(availableMs) ? availableMs : nowMs,
      );
      targetMs = Math.min(effectiveDebounce, maxWaitDeadline);
    }

    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(0, targetMs - nowMs));
    this.cancelCoordinator(ownerId, coordinatorId);

    const fireAtMs = nowMs + delayMs;
    const timer = setTimeout(() => {
      this.timers.delete(k);
      if (this.closed) return;
      void this.drainOneBatch(ownerId, coordinatorId).catch((err) => {
        this.callbacks.onError?.(ownerId, coordinatorId, err);
      });
    }, delayMs);
    timer.unref?.();
    this.timers.set(k, { timer, fireAtMs });
  }

  private async drainOneBatch(
    ownerId: string,
    coordinatorId: string,
  ): Promise<{ claimed: number; ok: boolean; error?: string }> {
    const k = this.key(ownerId, coordinatorId);
    if (this.closed || this.inFlight.has(k)) return { claimed: 0, ok: true };
    if (!coordinatorId) return { claimed: 0, ok: false, error: 'Target session not configured.' };

    const coord = await this.resolveExecutionCoordinator(ownerId, coordinatorId);
    if (!coord || !coord.enabled || coord.deterministicOnly || !coord.coordinatorSessionId) {
      return {
        claimed: 0,
        ok: false,
        error: 'Target triage session is not configured or disabled.',
      };
    }

    this.inFlight.add(k);
    try {
      const nowIso = new Date(this.now()).toISOString();
      const batchId = `triage-${randomUUID()}`;
      const claimed = await this.store.claimTriageBatch(
        ownerId,
        coordinatorId,
        batchId,
        coord.maxBatchSize,
        nowIso,
      );
      if (claimed.length === 0) return { claimed: 0, ok: true };

      const activeEntries: BriefingTriageQueueEntry[] = [];
      const activeItems: BriefingItem[] = [];
      const skippedQueueIds: string[] = [];

      for (const entry of claimed) {
        const item = await this.store.getItem(ownerId, entry.itemId);
        if (!item || item.status !== 'open') {
          skippedQueueIds.push(entry.id);
          continue;
        }
        activeEntries.push(entry);
        activeItems.push(item);
      }

      if (skippedQueueIds.length > 0) {
        await this.store.completeTriageBatch(ownerId, coordinatorId, skippedQueueIds, nowIso);
      }

      if (activeEntries.length === 0) {
        this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
        return { claimed: claimed.length, ok: true };
      }

      for (const item of activeItems) {
        await this.store.updateItemTriage(ownerId, item.id, {
          triageStatus: 'triaging',
          triageError: null,
        });
      }
      this.lastBatchByKey.set(k, { batchId });
      this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);

      const execResult = await this.callbacks.executeBatch({
        ownerId,
        coordinator: coord,
        batchId,
        queueEntries: activeEntries,
        items: activeItems,
      });

      const finishedIso = new Date(this.now()).toISOString();
      if (execResult.ok) {
        await this.store.completeTriageBatch(
          ownerId,
          coordinatorId,
          activeEntries.map((e) => e.id),
          finishedIso,
        );
        this.lastBatchByKey.set(k, { batchId });
        this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
        return { claimed: activeEntries.length, ok: true };
      }

      const errMsg = execResult.error || '目标会话分拣失败，请稍后重试。';
      const maxAttemptsSeen = Math.max(...activeEntries.map((e) => e.attempts));
      const backoffMs =
        RETRY_BACKOFF_MS[Math.min(Math.max(0, maxAttemptsSeen - 1), RETRY_BACKOFF_MS.length - 1)]!;
      const nextAvailableAt = new Date(this.now() + backoffMs).toISOString();
      const outcome = await this.store.requeueOrFailTriageBatch(
        ownerId,
        coordinatorId,
        activeEntries.map((e) => e.id),
        errMsg,
        briefingLimits.maxTriageAttempts,
        nextAvailableAt,
        finishedIso,
      );
      for (const itemId of outcome.requeued) {
        await this.store.updateItemTriage(ownerId, itemId, {
          triageStatus: 'queued',
          triageError: errMsg,
        });
      }
      for (const itemId of outcome.failed) {
        await this.store.updateItemTriage(ownerId, itemId, {
          triageStatus: 'failed',
          triageError: errMsg,
        });
      }
      this.lastBatchByKey.set(k, { batchId, lastError: errMsg });
      this.callbacks.onQueueStateChanged?.(ownerId, coordinatorId);
      return { claimed: activeEntries.length, ok: false, error: errMsg };
    } finally {
      this.inFlight.delete(k);
      const shouldRecheck = this.recheckAfterFinish.delete(k);
      if (!this.closed) {
        const remaining = await this.store.getTriageQueueCounts(ownerId, coordinatorId);
        if (remaining.queued > 0 || shouldRecheck) {
          await this.scheduleCoordinator(ownerId, coordinatorId);
        }
      }
    }
  }

  activeTimerCount(): number {
    return this.timers.size;
  }

  isInFlight(ownerId: string, coordinatorId: string): boolean {
    return this.inFlight.has(this.key(ownerId, coordinatorId));
  }
}
