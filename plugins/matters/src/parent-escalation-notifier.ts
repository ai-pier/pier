import { PierError, type Activity, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, PluginOperationRecord } from '@ai-pier/core/runtime';
import { delegationEscalationAlertedRevision } from './callback-state.ts';
import { isSupervisorBusy } from './child-round.ts';
import { setBoundedMap, type TrustedIdleContext } from './member-anomaly-state.ts';
import type { MatterDelegation } from './model.ts';
import { dispatchParentEscalationGroup } from './parent-escalation-dispatch.ts';
import {
  classifyParentEscalationRaisedBy,
  type VerifiedParentAlert,
} from './parent-escalation-format.ts';
import {
  loadParentEscalationBacklog,
  MAX_DEFERRED_ENTRIES,
  MAX_PARENT_ESCALATION_AUTO_RETRIES,
  MAX_PENDING_ENTRIES,
  reconcileEscalationAlertOperation,
  resolveParentAlertRetryDelayMs,
  resolveParentEscalationDeliveryGroups,
  trySetBoundedMapNoEvict,
  type PendingParentAlert,
} from './parent-escalation-recovery.ts';
import type { MattersStoreLike } from './store-types.ts';

export {
  classifyParentEscalationRaisedBy,
  formatParentEscalationAlertEnvelope,
  MAX_PARENT_ESCALATION_BATCH,
  type ParentEscalationAlertItem,
  type ParentEscalationRaisedByKind,
} from './parent-escalation-format.ts';
export { MAX_DEFERRED_ENTRIES, MAX_PENDING_ENTRIES } from './parent-escalation-recovery.ts';

export const DEFAULT_PARENT_ESCALATION_DEBOUNCE_MS = 10_000;

const MAX_IDLE_SEQ_ENTRIES = 2048;

function stripAlertDueAt(entry: PendingParentAlert): PendingParentAlert {
  return {
    delegationId: entry.delegationId,
    escalationRevision: entry.escalationRevision,
    ...(entry.parentMatterId && { parentMatterId: entry.parentMatterId }),
    ...(entry.claimedRequestId && { claimedRequestId: entry.claimedRequestId }),
  };
}

export interface ParentEscalationNotifierOptions {
  debounceMs?: number;
  retryBackoffMs?: readonly number[];
  getActivity(sessionId: string): Activity | undefined;
  stopped(): boolean;
  isShuttingDown?(): boolean;
}

/**
 * Single-hop anti-silence notifier: when a child-matter delegation enters `needs-human`
 * with `raisedBy` classified as `'system'` or `'agent'` (including child coordinator
 * `matter_escalate`), alerts the active parent matter's active coordinator (same
 * `ownerId`, strictly 1 hop, never bubbles to grandparent, never creates a new `needs-human`).
 *
 * Guardrails:
 * 1. Strict 1-hop (`replyMode="none"`), failure isolated to warn log.
 * 2. Symmetric SQLite + PostgreSQL two-phase CAS (`claimed` -> `delivered`) with durable `requestId`.
 * 3. Unified pre-delivery transient failure rollback (via `callback-errors.ts`) with bounded backoff.
 * 4. Busy deferral + debounce + SendJournal startup recovery + pre-send TOCTOU + 16-item batch cap.
 */
export class ParentEscalationNotifier {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly options: ParentEscalationNotifierOptions;
  private readonly debounceMs: number;
  private readonly retryBackoffMs?: readonly number[];
  private readonly pending = new Map<string, PendingParentAlert>();
  private readonly queuedEntries = new Map<string, PendingParentAlert>();
  private readonly queuedTrustedIdle = new Map<string, number>();
  private readonly deferred = new Map<string, PendingParentAlert>();
  private readonly inFlightDelegationIds = new Set<string>();
  private readonly idleSeqBySession = new Map<string, number>();
  private readonly busyAfterIdleSeq = new Map<string, number>();
  private readonly retryAttempts = new Map<string, number>();
  private flushTimer: NodeJS.Timeout | undefined;
  private flushTimerDueAt: number | undefined;
  private isFlushing = false;
  private queuedHasDeferred = false;
  private pendingBacklog = false;
  private deferredBacklog = false;
  private isRefillingBacklog = false;
  private refillRequested = false;
  private draining = false;
  private closed = false;

  constructor(
    store: MattersStoreLike,
    host: PierPluginServerHost,
    options: ParentEscalationNotifierOptions,
  ) {
    this.store = store;
    this.host = host;
    this.options = options;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_PARENT_ESCALATION_DEBOUNCE_MS);
    this.retryBackoffMs = options.retryBackoffMs;
  }

  hasPendingTimers(): boolean {
    return this.flushTimer !== undefined;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  queuedCount(): number {
    return this.queuedEntries.size;
  }

  deferredCount(): number {
    return this.deferred.size;
  }

  hasRecoveryBacklog(): boolean {
    return this.pendingBacklog || this.deferredBacklog;
  }

  beginShutdown(): void {
    this.draining = true;
    this.clearFlushTimer();
  }

  close(): void {
    this.closed = true;
    this.draining = true;
    this.clearFlushTimer();
    this.pendingBacklog = false;
    this.deferredBacklog = false;
    this.refillRequested = false;
    this.queuedHasDeferred = false;
    this.pending.clear();
    this.queuedEntries.clear();
    this.queuedTrustedIdle.clear();
    this.deferred.clear();
    this.inFlightDelegationIds.clear();
    this.idleSeqBySession.clear();
    this.busyAfterIdleSeq.clear();
    this.retryAttempts.clear();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
      this.flushTimerDueAt = undefined;
    }
  }

  private isStopping(): boolean {
    return (
      this.closed ||
      this.draining ||
      this.options.stopped() ||
      Boolean(this.options.isShuttingDown?.()) ||
      Boolean(this.host.isShuttingDown?.())
    );
  }

  private getIdleSeq(sessionId: string): number {
    return this.idleSeqBySession.get(sessionId) ?? 0;
  }

  private bumpIdleSeq(sessionId: string): number {
    const next = this.getIdleSeq(sessionId) + 1;
    setBoundedMap(this.idleSeqBySession, sessionId, next, MAX_IDLE_SEQ_ENTRIES);
    return next;
  }

  private hasBusySinceIdle(sessionId: string, idleSeq: number): boolean {
    return (
      this.getIdleSeq(sessionId) === idleSeq && this.busyAfterIdleSeq.get(sessionId) === idleSeq
    );
  }

  onSupervisorBusy(sessionId: string): void {
    if (this.isStopping() || !sessionId) return;
    setBoundedMap(
      this.busyAfterIdleSeq,
      sessionId,
      this.getIdleSeq(sessionId),
      MAX_IDLE_SEQ_ENTRIES,
    );
  }

  private insertPending(entry: PendingParentAlert): void {
    if (!trySetBoundedMapNoEvict(this.pending, entry.delegationId, entry, MAX_PENDING_ENTRIES)) {
      this.pendingBacklog = true;
    }
  }

  observe(delegation: MatterDelegation, options?: { delayMs?: number }): void {
    if (this.isStopping()) return;
    if (!classifyParentEscalationRaisedBy(delegation)) return;
    const alerted = delegationEscalationAlertedRevision(delegation);
    if (alerted !== undefined && alerted >= delegation.escalationRevision) return;
    const now = Date.now();
    const existing = this.pending.get(delegation.id);
    const delayMs = options?.delayMs ?? this.debounceMs;
    const dueAt =
      options?.delayMs !== undefined
        ? now + Math.max(0, delayMs)
        : (existing?.dueAt ?? now + delayMs);
    this.insertPending({
      delegationId: delegation.id,
      escalationRevision: delegation.escalationRevision,
      ...(existing?.parentMatterId && { parentMatterId: existing.parentMatterId }),
      dueAt,
    });
    this.scheduleNextFlush();
  }

  private needsBacklogRefill(): boolean {
    return (
      (this.pendingBacklog && this.pending.size < MAX_PENDING_ENTRIES) ||
      (this.deferredBacklog && this.deferred.size < MAX_DEFERRED_ENTRIES)
    );
  }

  private async refillBacklogFromStore(force = false): Promise<void> {
    if (this.isStopping()) return;
    if (!force && !this.needsBacklogRefill()) return;
    if (this.isRefillingBacklog) {
      this.refillRequested = true;
      return;
    }
    this.isRefillingBacklog = true;
    try {
      let runAgain = true;
      while (runAgain && !this.isStopping()) {
        runAgain = false;
        this.refillRequested = false;
        const hadPending = this.pendingBacklog;
        const hadDeferred = this.deferredBacklog;
        this.pendingBacklog = false;
        this.deferredBacklog = false;
        try {
          await loadParentEscalationBacklog({
            store: this.store,
            host: this.host,
            isStopping: () => this.isStopping(),
            pending: this.pending,
            queuedEntries: this.queuedEntries,
            deferred: this.deferred,
            inFlightDelegationIds: this.inFlightDelegationIds,
            debounceMs: this.debounceMs,
            onPendingOverflow: () => {
              this.pendingBacklog = true;
            },
            onDeferredOverflow: () => {
              this.deferredBacklog = true;
            },
          });
          if (this.isStopping()) {
            this.pendingBacklog ||= hadPending;
            this.deferredBacklog ||= hadDeferred;
            return;
          }
          this.scheduleNextFlush();
        } catch (error) {
          this.pendingBacklog ||= hadPending;
          this.deferredBacklog ||= hadDeferred;
          if (!this.isStopping()) {
            this.host.log('warn', 'pier.matters.parent_escalation_backlog_refill_failed', {
              code: error instanceof PierError ? error.code : 'backlog_refill_failed',
            });
          }
          return;
        }
        if (this.refillRequested && this.needsBacklogRefill()) runAgain = true;
      }
    } finally {
      this.isRefillingBacklog = false;
    }
  }

  async recoverPending(): Promise<void> {
    await this.refillBacklogFromStore(true);
  }

  async handleOperationReconciled(record: PluginOperationRecord): Promise<void> {
    await reconcileEscalationAlertOperation({
      store: this.store,
      host: this.host,
      record,
      isStopping: () => this.isStopping(),
      onReleased: (d) => this.observe(d),
    });
  }

  async onSupervisorIdle(idleSessionId: string): Promise<void> {
    if (this.isStopping()) return;
    if (isSupervisorBusy(this.options.getActivity(idleSessionId))) return;
    const idleSeq = this.bumpIdleSeq(idleSessionId);
    this.busyAfterIdleSeq.delete(idleSessionId);
    await this.flushDeferredForSupervisor(idleSessionId, idleSeq);
  }

  private scheduleNextFlush(): void {
    if (this.isStopping()) return;
    let earliest: number | undefined;
    for (const entry of this.pending.values()) {
      const dueAt = entry.dueAt ?? 0;
      if (earliest === undefined || dueAt < earliest) earliest = dueAt;
    }
    if (earliest === undefined) {
      this.clearFlushTimer();
      return;
    }
    if (
      this.flushTimer !== undefined &&
      this.flushTimerDueAt !== undefined &&
      this.flushTimerDueAt <= earliest
    ) {
      return;
    }
    this.clearFlushTimer();
    const delayMs = Math.max(0, earliest - Date.now());
    this.flushTimerDueAt = earliest;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushTimerDueAt = undefined;
      this.flushDue();
    }, delayMs);
    this.flushTimer.unref();
  }

  private flushDue(): void {
    if (this.isStopping()) return;
    const now = Date.now();
    const batch: PendingParentAlert[] = [];
    for (const [key, entry] of this.pending) {
      if ((entry.dueAt ?? 0) > now) continue;
      this.pending.delete(key);
      this.deferred.delete(key);
      batch.push(stripAlertDueAt(entry));
    }
    this.scheduleNextFlush();
    if (batch.length === 0) return;
    void this.enqueueDelivery(batch).catch((error) => {
      if (!this.isStopping()) {
        this.host.log('warn', 'pier.matters.parent_escalation_flush_failed', {
          entryCount: batch.length,
          code: error instanceof PierError ? error.code : 'flush_failed',
        });
      }
    });
  }

  private deferEntry(entry: PendingParentAlert): void {
    if (
      !trySetBoundedMapNoEvict(
        this.deferred,
        entry.delegationId,
        stripAlertDueAt(entry),
        MAX_DEFERRED_ENTRIES,
      )
    ) {
      this.deferredBacklog = true;
    }
  }

  private deferVerified(items: readonly VerifiedParentAlert[], claimedRequestId?: string): void {
    for (const item of items) {
      this.deferEntry({
        delegationId: item.delegation.id,
        escalationRevision: item.delegation.escalationRevision,
        parentMatterId: item.parentMatter.id,
        ...(claimedRequestId && { claimedRequestId }),
      });
    }
  }

  private scheduleTransientBackoff(items: readonly VerifiedParentAlert[]): void {
    for (const item of items) {
      const key = `${item.delegation.id}:${item.delegation.escalationRevision}`;
      const attempt = (this.retryAttempts.get(key) ?? 0) + 1;
      if (attempt > MAX_PARENT_ESCALATION_AUTO_RETRIES) {
        this.deferEntry({
          delegationId: item.delegation.id,
          escalationRevision: item.delegation.escalationRevision,
          parentMatterId: item.parentMatter.id,
        });
        continue;
      }
      setBoundedMap(this.retryAttempts, key, attempt, MAX_PENDING_ENTRIES);
      const delayMs = resolveParentAlertRetryDelayMs(attempt, this.retryBackoffMs);
      this.insertPending({
        delegationId: item.delegation.id,
        escalationRevision: item.delegation.escalationRevision,
        parentMatterId: item.parentMatter.id,
        dueAt: Date.now() + delayMs,
      });
    }
    this.scheduleNextFlush();
  }

  private isIdleSessionNoLongerIdle(sessionId: string, idleSeq: number): boolean {
    return (
      this.hasBusySinceIdle(sessionId, idleSeq) ||
      isSupervisorBusy(this.options.getActivity(sessionId))
    );
  }

  private async flushDeferredForSupervisor(idleSessionId: string, idleSeq: number): Promise<void> {
    if (this.isStopping() || (this.deferred.size === 0 && !this.deferredBacklog)) return;
    if (this.isIdleSessionNoLongerIdle(idleSessionId, idleSeq)) return;
    const bindings = await this.store.sessionBindings(idleSessionId);
    if (this.isStopping() || this.isIdleSessionNoLongerIdle(idleSessionId, idleSeq)) return;
    const activeCoordinatorMatters = new Set(
      bindings
        .filter((b) => b.role === 'coordinator' && b.workState === 'active' && !b.handedOverTo)
        .map((b) => b.matterId),
    );
    if (activeCoordinatorMatters.size === 0) return;

    if (this.deferred.size === 0 && this.deferredBacklog) {
      await this.refillBacklogFromStore();
      if (this.isStopping()) return;
    }

    const matched: PendingParentAlert[] = [];
    for (const [key, entry] of this.deferred) {
      if (entry.parentMatterId && !activeCoordinatorMatters.has(entry.parentMatterId)) continue;
      this.deferred.delete(key);
      matched.push(entry);
    }
    if (matched.length === 0) return;
    await this.enqueueDelivery(matched, { sessionId: idleSessionId, idleSeq }, true);
  }

  private enqueueDelivery(
    entries: readonly PendingParentAlert[],
    trustedIdle?: TrustedIdleContext,
    fromDeferred = false,
  ): Promise<void> {
    if (this.isStopping() || entries.length === 0) return Promise.resolve();
    if (fromDeferred) this.queuedHasDeferred = true;
    for (const entry of entries) {
      if (
        !trySetBoundedMapNoEvict(
          this.queuedEntries,
          entry.delegationId,
          stripAlertDueAt(entry),
          MAX_PENDING_ENTRIES,
        )
      ) {
        this.pendingBacklog = true;
      }
    }
    if (trustedIdle) {
      const prev = this.queuedTrustedIdle.get(trustedIdle.sessionId) ?? 0;
      setBoundedMap(
        this.queuedTrustedIdle,
        trustedIdle.sessionId,
        Math.max(prev, trustedIdle.idleSeq),
        MAX_IDLE_SEQ_ENTRIES,
      );
    }
    if (this.isFlushing) return Promise.resolve();
    this.isFlushing = true;
    return this.drainDeliveryQueue();
  }

  private async drainDeliveryQueue(): Promise<void> {
    let progressed = false;
    try {
      while (!this.isStopping() && this.queuedEntries.size > 0) {
        const batch = [...this.queuedEntries.values()];
        const fromDeferred = this.queuedHasDeferred;
        this.queuedEntries.clear();
        this.queuedHasDeferred = false;
        const trustedIdleBySession =
          this.queuedTrustedIdle.size > 0 ? new Map(this.queuedTrustedIdle) : undefined;
        this.queuedTrustedIdle.clear();
        for (const item of batch) this.inFlightDelegationIds.add(item.delegationId);
        try {
          if (await this.deliverEntries(batch, trustedIdleBySession, fromDeferred)) {
            progressed = true;
          }
        } finally {
          for (const item of batch) this.inFlightDelegationIds.delete(item.delegationId);
        }
      }
    } finally {
      this.isFlushing = false;
    }
    if (!this.isStopping() && progressed && this.needsBacklogRefill()) {
      await this.refillBacklogFromStore();
    }
  }

  private async deliverEntries(
    entries: readonly PendingParentAlert[],
    trustedIdleBySession?: ReadonlyMap<string, number>,
    fromDeferred = false,
  ): Promise<boolean> {
    if (this.isStopping() || entries.length === 0) return false;

    const idleSeqBeforeList = new Map(this.idleSeqBySession);
    let sessionsById: Map<string, Session>;
    try {
      const listed = await this.host.listSessions();
      if (this.isStopping()) return false;
      sessionsById = new Map(listed.sessions.map((s) => [s.id, s]));
    } catch (error) {
      if (this.isStopping()) return false;
      this.host.log('warn', 'pier.matters.parent_escalation_catalog_unavailable', {
        entryCount: entries.length,
        code: error instanceof PierError ? error.code : 'catalog_failed',
      });
      for (const entry of entries) this.deferEntry(entry);
      return false;
    }

    const { readyByGroup, progressed: resolvedProgressed } =
      await resolveParentEscalationDeliveryGroups({
        store: this.store,
        host: this.host,
        entries,
        sessionsById,
        idleSeqBeforeList,
        trustedIdleBySession,
        fromDeferred,
        isStopping: () => this.isStopping(),
        getIdleSeq: (id) => this.getIdleSeq(id),
        hasBusySinceIdle: (id, seq) => this.hasBusySinceIdle(id, seq),
        getActivity: (id) => this.options.getActivity(id),
        deferEntry: (entry) => this.deferEntry(entry),
      });
    let progressed = resolvedProgressed;

    if (this.isStopping() || readyByGroup.size === 0) return progressed;

    for (const group of readyByGroup.values()) {
      let requeuedCount = 0;
      await dispatchParentEscalationGroup(this.store, this.host, group, {
        getActivity: (id) => this.options.getActivity(id),
        isStopping: () => this.isStopping(),
        isClosed: () => this.closed,
        getIdleSeq: (id) => this.getIdleSeq(id),
        hasBusySinceIdle: (id, seq) => this.hasBusySinceIdle(id, seq),
        deferVerified: (items, claimedReqId) => {
          requeuedCount += items.length;
          this.deferVerified(items, claimedReqId);
        },
        scheduleTransientBackoff: (items) => {
          requeuedCount += items.length;
          this.scheduleTransientBackoff(items);
        },
        clearRetryAttempts: (items) => {
          if (items.length > 0) progressed = true;
          for (const item of items) {
            this.retryAttempts.delete(
              `${item.delegation.id}:${item.delegation.escalationRevision}`,
            );
          }
        },
        scheduleDeferredIdleRetry: (parentCoordId, retryIdleSeq) => {
          queueMicrotask(() => {
            if (!this.isStopping()) {
              void this.flushDeferredForSupervisor(parentCoordId, retryIdleSeq).catch(
                (retryError) => {
                  if (!this.isStopping()) {
                    this.host.log('warn', 'pier.matters.parent_escalation_retry_failed', {
                      parentCoordinatorSessionId: parentCoordId,
                      code: retryError instanceof PierError ? retryError.code : 'retry_failed',
                    });
                  }
                },
              );
            }
          });
        },
      });
      if (group.items.length > requeuedCount) progressed = true;
    }
    return progressed;
  }
}
