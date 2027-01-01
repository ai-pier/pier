import { PierError, type Activity, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, PluginOperationRecord } from '@ai-pier/core/runtime';
import {
  delegationEscalationAlertedRevision,
  delegationEscalationAlertRequestId,
  delegationEscalationAlertState,
} from './callback-state.ts';
import { isSupervisorBusy } from './child-round.ts';
import { setBoundedMap, type TrustedIdleContext } from './member-anomaly-state.ts';
import type { MatterDelegation } from './model.ts';
import {
  dispatchParentEscalationGroup,
  type ParentEscalationDispatchGroup,
} from './parent-escalation-dispatch.ts';
import {
  classifyParentEscalationRaisedBy,
  resolveSingleHopParentTarget,
  type VerifiedParentAlert,
} from './parent-escalation-format.ts';
import {
  MAX_PARENT_ESCALATION_AUTO_RETRIES,
  reconcileEscalationAlertOperation,
  recoverClaimedEscalationAlerts,
  resolveParentAlertRetryDelayMs,
} from './parent-escalation-recovery.ts';
import type { MattersStoreLike } from './store-types.ts';

export {
  classifyParentEscalationRaisedBy,
  formatParentEscalationAlertEnvelope,
  MAX_PARENT_ESCALATION_BATCH,
  type ParentEscalationAlertItem,
  type ParentEscalationRaisedByKind,
} from './parent-escalation-format.ts';

export const DEFAULT_PARENT_ESCALATION_DEBOUNCE_MS = 10_000;

const MAX_PENDING_ENTRIES = 512;
const MAX_DEFERRED_ENTRIES = 256;
const MAX_IDLE_SEQ_ENTRIES = 2048;

interface PendingParentAlert {
  delegationId: string;
  escalationRevision: number;
  parentMatterId?: string;
  dueAt?: number;
  /** Non-empty only when replaying a `claimed` alert after `operation_not_found` recovery. */
  claimedRequestId?: string;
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
  private readonly idleSeqBySession = new Map<string, number>();
  private readonly busyAfterIdleSeq = new Map<string, number>();
  private readonly retryAttempts = new Map<string, number>();
  private flushTimer: NodeJS.Timeout | undefined;
  private flushTimerDueAt: number | undefined;
  private isFlushing = false;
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

  deferredCount(): number {
    return this.deferred.size;
  }

  beginShutdown(): void {
    this.draining = true;
    this.clearFlushTimer();
  }

  close(): void {
    this.closed = true;
    this.draining = true;
    this.clearFlushTimer();
    this.pending.clear();
    this.queuedEntries.clear();
    this.queuedTrustedIdle.clear();
    this.deferred.clear();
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
    setBoundedMap(
      this.pending,
      delegation.id,
      {
        delegationId: delegation.id,
        escalationRevision: delegation.escalationRevision,
        ...(existing?.parentMatterId && { parentMatterId: existing.parentMatterId }),
        dueAt,
      },
      MAX_PENDING_ENTRIES,
    );
    this.scheduleNextFlush();
  }

  private scheduleClaimedReplay(requestId: string, group: readonly MatterDelegation[]): void {
    if (this.isStopping() || group.length === 0) return;
    const dueAt = Date.now() + this.debounceMs;
    for (const d of group) {
      setBoundedMap(
        this.pending,
        d.id,
        {
          delegationId: d.id,
          escalationRevision: d.escalationRevision,
          claimedRequestId: requestId,
          dueAt,
        },
        MAX_PENDING_ENTRIES,
      );
    }
    this.scheduleNextFlush();
  }

  async recoverPending(): Promise<void> {
    if (this.isStopping()) return;
    const unalerted = await this.store.listUnalertedSystemEscalations();
    if (this.isStopping()) return;
    for (const d of unalerted) {
      this.observe(d);
    }
    await recoverClaimedEscalationAlerts({
      store: this.store,
      host: this.host,
      isStopping: () => this.isStopping(),
      onReleased: (d) => this.observe(d),
      onReplayClaimed: (requestId, group) => this.scheduleClaimedReplay(requestId, group),
    });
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
      batch.push({
        delegationId: entry.delegationId,
        escalationRevision: entry.escalationRevision,
        ...(entry.parentMatterId && { parentMatterId: entry.parentMatterId }),
        ...(entry.claimedRequestId && { claimedRequestId: entry.claimedRequestId }),
      });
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
    setBoundedMap(
      this.deferred,
      entry.delegationId,
      {
        delegationId: entry.delegationId,
        escalationRevision: entry.escalationRevision,
        ...(entry.parentMatterId && { parentMatterId: entry.parentMatterId }),
        ...(entry.claimedRequestId && { claimedRequestId: entry.claimedRequestId }),
      },
      MAX_DEFERRED_ENTRIES,
    );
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
      setBoundedMap(
        this.pending,
        item.delegation.id,
        {
          delegationId: item.delegation.id,
          escalationRevision: item.delegation.escalationRevision,
          parentMatterId: item.parentMatter.id,
          dueAt: Date.now() + delayMs,
        },
        MAX_PENDING_ENTRIES,
      );
    }
    this.scheduleNextFlush();
  }

  private async flushDeferredForSupervisor(idleSessionId: string, idleSeq: number): Promise<void> {
    if (this.isStopping() || this.deferred.size === 0) return;
    if (
      this.hasBusySinceIdle(idleSessionId, idleSeq) ||
      isSupervisorBusy(this.options.getActivity(idleSessionId))
    ) {
      return;
    }
    const bindings = await this.store.sessionBindings(idleSessionId);
    if (this.isStopping()) return;
    if (
      this.hasBusySinceIdle(idleSessionId, idleSeq) ||
      isSupervisorBusy(this.options.getActivity(idleSessionId))
    ) {
      return;
    }
    const activeCoordinatorMatters = new Set(
      bindings
        .filter((b) => b.role === 'coordinator' && b.workState === 'active' && !b.handedOverTo)
        .map((b) => b.matterId),
    );
    if (activeCoordinatorMatters.size === 0) return;

    const matched: PendingParentAlert[] = [];
    for (const [key, entry] of this.deferred) {
      if (entry.parentMatterId && !activeCoordinatorMatters.has(entry.parentMatterId)) continue;
      this.deferred.delete(key);
      matched.push(entry);
    }
    if (matched.length === 0) return;
    await this.enqueueDelivery(matched, { sessionId: idleSessionId, idleSeq });
  }

  private enqueueDelivery(
    entries: readonly PendingParentAlert[],
    trustedIdle?: TrustedIdleContext,
  ): Promise<void> {
    if (this.isStopping() || entries.length === 0) return Promise.resolve();
    for (const entry of entries) {
      setBoundedMap(
        this.queuedEntries,
        entry.delegationId,
        {
          delegationId: entry.delegationId,
          escalationRevision: entry.escalationRevision,
          ...(entry.parentMatterId && { parentMatterId: entry.parentMatterId }),
          ...(entry.claimedRequestId && { claimedRequestId: entry.claimedRequestId }),
        },
        MAX_PENDING_ENTRIES,
      );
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
    try {
      while (!this.isStopping() && this.queuedEntries.size > 0) {
        const batch = [...this.queuedEntries.values()];
        this.queuedEntries.clear();
        const trustedIdleBySession =
          this.queuedTrustedIdle.size > 0 ? new Map(this.queuedTrustedIdle) : undefined;
        this.queuedTrustedIdle.clear();
        await this.deliverEntries(batch, trustedIdleBySession);
      }
    } finally {
      this.isFlushing = false;
    }
  }

  private async deliverEntries(
    entries: readonly PendingParentAlert[],
    trustedIdleBySession?: ReadonlyMap<string, number>,
  ): Promise<void> {
    if (this.isStopping() || entries.length === 0) return;

    const idleSeqBeforeList = new Map(this.idleSeqBySession);
    let sessionsById: Map<string, Session>;
    try {
      const listed = await this.host.listSessions();
      if (this.isStopping()) return;
      sessionsById = new Map(listed.sessions.map((s) => [s.id, s]));
    } catch (error) {
      if (this.isStopping()) return;
      this.host.log('warn', 'pier.matters.parent_escalation_catalog_unavailable', {
        entryCount: entries.length,
        code: error instanceof PierError ? error.code : 'catalog_failed',
      });
      for (const entry of entries) this.deferEntry(entry);
      return;
    }

    const readyByGroup = new Map<string, ParentEscalationDispatchGroup>();
    for (const entry of entries) {
      if (this.isStopping()) return;
      const latest = await this.store.getDelegation(entry.delegationId);
      if (this.isStopping() || !latest) continue;
      if (entry.claimedRequestId) {
        if (
          delegationEscalationAlertedRevision(latest) !== latest.escalationRevision ||
          delegationEscalationAlertState(latest) !== 'claimed' ||
          delegationEscalationAlertRequestId(latest) !== entry.claimedRequestId
        ) {
          continue;
        }
      }
      const target = await resolveSingleHopParentTarget(
        this.store,
        latest,
        entry.claimedRequestId ? { includeAlerted: true } : undefined,
      );
      if (this.isStopping() || !target) continue;

      const parentCoordId = target.parentCoordinatorSessionId;
      const liveCoord = sessionsById.get(parentCoordId);
      if (!liveCoord || liveCoord.archived === true) {
        this.host.log('warn', 'pier.matters.parent_escalation_coordinator_unavailable', {
          delegationId: latest.id,
          matterId: latest.matterId,
          parentMatterId: target.parentMatter.id,
          parentCoordinatorSessionId: parentCoordId,
          reason: !liveCoord ? 'missing_in_catalog' : 'archived',
        });
        continue;
      }

      const seqBefore = idleSeqBeforeList.get(parentCoordId) ?? 0;
      const currentIdleSeq = this.getIdleSeq(parentCoordId);
      const idleArrivedDuringList = currentIdleSeq !== seqBefore;
      const trustedIdleSeq = trustedIdleBySession?.get(parentCoordId);
      const matchesTrustedIdle = trustedIdleSeq !== undefined && currentIdleSeq >= trustedIdleSeq;
      const busySinceLatestIdle = this.hasBusySinceIdle(parentCoordId, currentIdleSeq);
      const cachedActivity = this.options.getActivity(parentCoordId);
      const trustLiveIdle = (matchesTrustedIdle || idleArrivedDuringList) && !busySinceLatestIdle;
      const coordBusy = trustLiveIdle
        ? isSupervisorBusy(cachedActivity)
        : isSupervisorBusy(cachedActivity) || isSupervisorBusy(liveCoord.activity);
      if (coordBusy) {
        this.deferEntry({
          delegationId: latest.id,
          escalationRevision: latest.escalationRevision,
          parentMatterId: target.parentMatter.id,
          ...(entry.claimedRequestId && { claimedRequestId: entry.claimedRequestId }),
        });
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

    if (this.isStopping() || readyByGroup.size === 0) return;

    for (const group of readyByGroup.values()) {
      await dispatchParentEscalationGroup(this.store, this.host, group, {
        getActivity: (id) => this.options.getActivity(id),
        isStopping: () => this.isStopping(),
        isClosed: () => this.closed,
        getIdleSeq: (id) => this.getIdleSeq(id),
        hasBusySinceIdle: (id, seq) => this.hasBusySinceIdle(id, seq),
        deferVerified: (items, claimedReqId) => this.deferVerified(items, claimedReqId),
        scheduleTransientBackoff: (items) => this.scheduleTransientBackoff(items),
        clearRetryAttempts: (items) => {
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
    }
  }
}
