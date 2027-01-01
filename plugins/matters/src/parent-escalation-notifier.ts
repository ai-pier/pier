import { PierError, type Activity, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, PluginOperationRecord } from '@ai-pier/core/runtime';
import { delegationEscalationAlertedRevision } from './callback-state.ts';
import { isSupervisorBusy } from './child-round.ts';
import { setBoundedMap, type TrustedIdleContext } from './member-anomaly-state.ts';
import type { MatterDelegation } from './model.ts';
import { dispatchParentEscalationGroup } from './parent-escalation-dispatch.ts';
import {
  classifyParentEscalationRaisedBy,
  MAX_PARENT_ESCALATION_BATCH,
  type VerifiedParentAlert,
} from './parent-escalation-format.ts';
import {
  addBoundedSet,
  drainMatchedSupervisorAlerts,
  loadParentEscalationBacklog,
  makeAlertEntry,
  MAX_DEFERRED_ENTRIES,
  MAX_KNOWN_BUSY_PARENTS,
  MAX_PARENT_ESCALATION_AUTO_RETRIES,
  MAX_PENDING_ENTRIES,
  reconcileEscalationAlertOperation,
  resolveParentAlertRetryDelayMs,
  resolveParentEscalationDeliveryGroups,
  stripAlertDueAt,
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

export interface ParentEscalationNotifierOptions {
  debounceMs?: number;
  retryBackoffMs?: readonly number[];
  getActivity(sessionId: string): Activity | undefined;
  stopped(): boolean;
  isShuttingDown?(): boolean;
}

/**
 * Single-hop anti-silence notifier: routes child-matter `needs-human` (`system`/`agent`)
 * escalations to the active parent matter's coordinator (1-hop `replyMode="none"`, two-phase
 * CAS, busy deferral with multi-parent fairness, debounce, SendJournal recovery, 16-item cap).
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
  private readonly knownBusyParents = new Set<string>();
  private readonly idleSeqBySession = new Map<string, number>();
  private readonly busyAfterIdleSeq = new Map<string, number>();
  private readonly retryAttempts = new Map<string, number>();
  private flushTimer: NodeJS.Timeout | undefined;
  private flushTimerDueAt: number | undefined;
  private isFlushing = false;
  private queuedHasDeferred = false;
  private pendingBacklog = false;
  private deferredBacklog = false;
  private knownBusyOverflowed = false;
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
    this.closed = this.draining = true;
    this.clearFlushTimer();
    this.pendingBacklog = this.deferredBacklog = this.knownBusyOverflowed = false;
    this.refillRequested = this.queuedHasDeferred = false;
    for (const m of [this.pending, this.queuedEntries, this.queuedTrustedIdle, this.deferred]) {
      m.clear();
    }
    for (const c of [this.inFlightDelegationIds, this.knownBusyParents, this.retryAttempts]) {
      c.clear();
    }
    this.idleSeqBySession.clear();
    this.busyAfterIdleSeq.clear();
  }

  private logWarn(
    event: string,
    error: unknown,
    extra?: Record<string, unknown>,
    fallbackCode = event,
  ): void {
    if (this.isStopping()) return;
    this.host.log('warn', `pier.matters.parent_escalation_${event}`, {
      ...extra,
      code: error instanceof PierError ? error.code : fallbackCode,
    });
  }

  private clearFlushTimer(): void {
    if (this.flushTimer === undefined) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.flushTimerDueAt = undefined;
  }

  private isStopping(): boolean {
    return (
      this.closed ||
      this.draining ||
      this.options.stopped() ||
      Boolean(this.options.isShuttingDown?.() || this.host.isShuttingDown?.())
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
    if (this.isStopping() || !classifyParentEscalationRaisedBy(delegation)) return;
    const alerted = delegationEscalationAlertedRevision(delegation);
    if (alerted !== undefined && alerted >= delegation.escalationRevision) return;
    const now = Date.now();
    const existing = this.pending.get(delegation.id);
    const dueAt =
      options?.delayMs !== undefined
        ? now + Math.max(0, options.delayMs)
        : (existing?.dueAt ?? now + this.debounceMs);
    this.insertPending({
      delegationId: delegation.id,
      escalationRevision: delegation.escalationRevision,
      ...(existing?.parentMatterId && { parentMatterId: existing.parentMatterId }),
      dueAt,
    });
    this.scheduleNextFlush();
  }

  private addKnownBusyParent(sessionId: string): void {
    if (addBoundedSet(this.knownBusyParents, sessionId, MAX_KNOWN_BUSY_PARENTS)) {
      this.knownBusyOverflowed = true;
    }
  }

  private removeKnownBusyParent(sessionId: string): void {
    this.knownBusyParents.delete(sessionId);
    if (this.knownBusyParents.size < MAX_KNOWN_BUSY_PARENTS) this.knownBusyOverflowed = false;
  }

  private loadBacklog(filter: {
    skipParentSessionIds?: ReadonlySet<string>;
    onlyParentSessionId?: string;
    loadedPendingIds?: string[];
  }): Promise<{ loadedPendingIds: string[] }> {
    return loadParentEscalationBacklog({
      store: this.store,
      host: this.host,
      isStopping: () => this.isStopping(),
      pending: this.pending,
      queuedEntries: this.queuedEntries,
      deferred: this.deferred,
      inFlightDelegationIds: this.inFlightDelegationIds,
      debounceMs: this.debounceMs,
      ...filter,
      onPendingOverflow: () => {
        this.pendingBacklog = true;
      },
      onDeferredOverflow: () => {
        this.deferredBacklog = true;
      },
    });
  }

  private needsBacklogRefill(): boolean {
    return (
      (this.pendingBacklog && this.pending.size < MAX_PENDING_ENTRIES) ||
      (this.deferredBacklog && this.deferred.size < MAX_DEFERRED_ENTRIES)
    );
  }

  private async refillBacklogFromStore(force = false): Promise<void> {
    if (this.isStopping() || (!force && !this.needsBacklogRefill())) return;
    if (this.isRefillingBacklog) {
      this.refillRequested = true;
      return;
    }
    this.isRefillingBacklog = true;
    try {
      let runAgain = true;
      while (runAgain && !this.isStopping()) {
        runAgain = this.refillRequested = false;
        const hadPending = this.pendingBacklog;
        const hadDeferred = this.deferredBacklog;
        this.pendingBacklog = this.deferredBacklog = false;
        const loadedPendingIds: string[] = [];
        try {
          await this.loadBacklog({ skipParentSessionIds: this.knownBusyParents, loadedPendingIds });
          if (this.isStopping()) {
            this.pendingBacklog ||= hadPending;
            this.deferredBacklog ||= hadDeferred;
            return;
          }
          if (loadedPendingIds.length > 0) this.scheduleNextFlush();
        } catch (error) {
          this.pendingBacklog = true;
          this.deferredBacklog ||= hadDeferred;
          if (!this.isStopping() && loadedPendingIds.length > 0) this.scheduleNextFlush();
          this.logWarn('backlog_refill_failed', error);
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
    if (this.isStopping() || isSupervisorBusy(this.options.getActivity(idleSessionId))) return;
    this.removeKnownBusyParent(idleSessionId);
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
    if (this.flushTimer !== undefined && (this.flushTimerDueAt ?? Infinity) <= earliest) return;
    this.clearFlushTimer();
    this.flushTimerDueAt = earliest;
    this.flushTimer = setTimeout(
      () => {
        this.flushTimer = undefined;
        this.flushTimerDueAt = undefined;
        this.flushDue();
      },
      Math.max(0, earliest - Date.now()),
    );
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
      this.logWarn('flush_failed', error, { entryCount: batch.length });
    });
  }

  private deferEntry(entry: PendingParentAlert, busyParentSessionId?: string): void {
    if (busyParentSessionId) this.addKnownBusyParent(busyParentSessionId);
    const clean = stripAlertDueAt(entry);
    if (!trySetBoundedMapNoEvict(this.deferred, entry.delegationId, clean, MAX_DEFERRED_ENTRIES)) {
      this.deferredBacklog = true;
    }
  }

  private deferVerified(items: readonly VerifiedParentAlert[], claimedRequestId?: string): boolean {
    let busyObserved = false;
    for (const item of items) {
      const busy = isSupervisorBusy(this.options.getActivity(item.parentCoordinatorSessionId));
      if (busy) busyObserved = true;
      this.deferEntry(
        makeAlertEntry(item, { claimedRequestId }),
        busy ? item.parentCoordinatorSessionId : undefined,
      );
    }
    return busyObserved;
  }

  private scheduleTransientBackoff(items: readonly VerifiedParentAlert[]): void {
    for (const item of items) {
      const key = `${item.delegation.id}:${item.delegation.escalationRevision}`;
      const attempt = (this.retryAttempts.get(key) ?? 0) + 1;
      if (attempt > MAX_PARENT_ESCALATION_AUTO_RETRIES) {
        this.deferEntry(makeAlertEntry(item));
        continue;
      }
      setBoundedMap(this.retryAttempts, key, attempt, MAX_PENDING_ENTRIES);
      const delayMs = resolveParentAlertRetryDelayMs(attempt, this.retryBackoffMs);
      this.insertPending(makeAlertEntry(item, { dueAt: Date.now() + delayMs }));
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
    const hasBacklog = () => this.deferredBacklog || this.pendingBacklog || this.isRefillingBacklog;
    if (
      this.isStopping() ||
      (this.deferred.size === 0 && !hasBacklog()) ||
      this.isIdleSessionNoLongerIdle(idleSessionId, idleSeq)
    ) {
      return;
    }
    this.removeKnownBusyParent(idleSessionId);
    const bindings = await this.store.sessionBindings(idleSessionId);
    if (this.isStopping() || this.isIdleSessionNoLongerIdle(idleSessionId, idleSeq)) return;
    const activeMatters = new Set(
      bindings
        .filter((b) => b.role === 'coordinator' && b.workState === 'active' && !b.handedOverTo)
        .map((b) => b.matterId),
    );
    if (activeMatters.size === 0) return;

    let deferredMatches = 0;
    for (const entry of this.deferred.values()) {
      if (!entry.parentMatterId || activeMatters.has(entry.parentMatterId)) deferredMatches += 1;
    }

    const recoveredIds: string[] = [];
    if (deferredMatches < MAX_PARENT_ESCALATION_BATCH && hasBacklog()) {
      const filter = { onlyParentSessionId: idleSessionId, loadedPendingIds: recoveredIds };
      try {
        await this.loadBacklog(filter);
      } catch (error) {
        this.pendingBacklog = this.deferredBacklog = true;
        this.logWarn('backlog_refill_failed', error, { parentCoordinatorSessionId: idleSessionId });
      }
      if (this.isStopping()) return;
      if (this.isIdleSessionNoLongerIdle(idleSessionId, idleSeq)) {
        if (recoveredIds.length > 0) {
          for (const id of recoveredIds) this.pending.delete(id);
          this.deferredBacklog = true;
          this.addKnownBusyParent(idleSessionId);
          this.scheduleNextFlush();
        }
        return;
      }
    }

    const matched = drainMatchedSupervisorAlerts(
      this.deferred,
      this.pending,
      activeMatters,
      recoveredIds,
    );
    if (recoveredIds.length > 0) this.scheduleNextFlush();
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
      const clean = stripAlertDueAt(entry);
      if (
        !trySetBoundedMapNoEvict(this.queuedEntries, entry.delegationId, clean, MAX_PENDING_ENTRIES)
      ) {
        this.pendingBacklog = true;
      }
    }
    if (trustedIdle) {
      const next = Math.max(
        this.queuedTrustedIdle.get(trustedIdle.sessionId) ?? 0,
        trustedIdle.idleSeq,
      );
      setBoundedMap(this.queuedTrustedIdle, trustedIdle.sessionId, next, MAX_IDLE_SEQ_ENTRIES);
    }
    if (this.isFlushing) return Promise.resolve();
    this.isFlushing = true;
    return this.drainDeliveryQueue();
  }

  private async drainDeliveryQueue(): Promise<void> {
    let progressed = false;
    let movedBusy = false;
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
          const out = await this.deliverEntries(batch, trustedIdleBySession, fromDeferred);
          progressed ||= out.progressed;
          movedBusy ||= out.movedBusy;
        } finally {
          for (const item of batch) this.inFlightDelegationIds.delete(item.delegationId);
        }
      }
    } finally {
      this.isFlushing = false;
    }
    if (this.isStopping()) return;
    const refillOnBusySkip =
      movedBusy &&
      !this.knownBusyOverflowed &&
      this.pendingBacklog &&
      this.pending.size < MAX_PENDING_ENTRIES;
    if ((progressed && this.needsBacklogRefill()) || refillOnBusySkip) {
      await this.refillBacklogFromStore();
    }
  }

  private async deliverEntries(
    entries: readonly PendingParentAlert[],
    trustedIdleBySession?: ReadonlyMap<string, number>,
    fromDeferred = false,
  ): Promise<{ progressed: boolean; movedBusy: boolean }> {
    const empty = { progressed: false, movedBusy: false };
    if (this.isStopping() || entries.length === 0) return empty;
    const idleSeqBeforeList = new Map(this.idleSeqBySession);
    let sessionsById: Map<string, Session>;
    try {
      const listed = await this.host.listSessions();
      if (this.isStopping()) return empty;
      sessionsById = new Map(listed.sessions.map((s) => [s.id, s]));
    } catch (error) {
      this.logWarn('catalog_unavailable', error, { entryCount: entries.length }, 'catalog_failed');
      if (!this.isStopping()) for (const entry of entries) this.deferEntry(entry);
      return empty;
    }

    let movedBusy = false;
    const hooks = {
      isStopping: () => this.isStopping(),
      getIdleSeq: (id: string) => this.getIdleSeq(id),
      hasBusySinceIdle: (id: string, seq: number) => this.hasBusySinceIdle(id, seq),
      getActivity: (id: string) => this.options.getActivity(id),
    };
    const { readyByGroup, progressed: resolvedProgressed } =
      await resolveParentEscalationDeliveryGroups({
        store: this.store,
        host: this.host,
        entries,
        sessionsById,
        idleSeqBeforeList,
        trustedIdleBySession,
        fromDeferred,
        ...hooks,
        deferEntry: (entry, busyParentSessionId) => {
          if (busyParentSessionId) movedBusy = true;
          this.deferEntry(entry, busyParentSessionId);
        },
      });
    let progressed = resolvedProgressed;
    if (this.isStopping() || readyByGroup.size === 0) return { progressed, movedBusy };

    for (const group of readyByGroup.values()) {
      let requeuedCount = 0;
      await dispatchParentEscalationGroup(this.store, this.host, group, {
        ...hooks,
        isClosed: () => this.closed,
        deferVerified: (items, claimedReqId) => {
          requeuedCount += items.length;
          if (this.deferVerified(items, claimedReqId)) movedBusy = true;
        },
        scheduleTransientBackoff: (items) => {
          requeuedCount += items.length;
          this.scheduleTransientBackoff(items);
        },
        clearRetryAttempts: (items) => {
          if (items.length > 0) progressed = true;
          for (const { delegation: d } of items) {
            this.retryAttempts.delete(`${d.id}:${d.escalationRevision}`);
          }
        },
        scheduleDeferredIdleRetry: (id, seq) =>
          queueMicrotask(() => {
            if (!this.isStopping()) {
              void this.flushDeferredForSupervisor(id, seq).catch((error) => {
                this.logWarn('retry_failed', error, { parentCoordinatorSessionId: id });
              });
            }
          }),
      });
      if (group.items.length > requeuedCount) {
        progressed = true;
        this.removeKnownBusyParent(group.parentCoordId);
      }
    }
    return { progressed, movedBusy };
  }
}
