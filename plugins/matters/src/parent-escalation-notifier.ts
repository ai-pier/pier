import { randomUUID } from 'node:crypto';
import { PierError, type Activity, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { delegationEscalationAlertedRevision } from './callback-state.ts';
import { isSupervisorBusy } from './child-round.ts';
import { setBoundedMap, type TrustedIdleContext } from './member-anomaly-state.ts';
import type { MatterDelegation } from './model.ts';
import {
  classifyParentEscalationRaisedBy,
  formatParentEscalationAlertEnvelope,
  MAX_PARENT_ESCALATION_BATCH,
  resolveSingleHopParentTarget,
  type VerifiedParentAlert,
} from './parent-escalation-format.ts';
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

const PRE_DELIVERY_ROLLBACK_CODES = new Set<string>([
  'send_in_progress',
  'server_shutting_down',
  'broker_detached',
]);

interface PendingParentAlert {
  delegationId: string;
  escalationRevision: number;
  parentMatterId?: string;
  dueAt?: number;
}

interface ClaimedParentAlert {
  item: VerifiedParentAlert;
  previousRevision: number | null;
}

export interface ParentEscalationNotifierOptions {
  debounceMs?: number;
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
 * 2. Symmetric SQLite + PostgreSQL CAS deduplication on `escalation_alerted_revision`.
 * 3. Busy deferral + 10s coalescing debounce + startup recovery + pre-send TOCTOU check.
 * 4. Hard batch cap of 16 delegation summaries per alert message.
 */
export class ParentEscalationNotifier {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly options: ParentEscalationNotifierOptions;
  private readonly debounceMs: number;
  private readonly pending = new Map<string, PendingParentAlert>();
  private readonly queuedEntries = new Map<string, PendingParentAlert>();
  private readonly queuedTrustedIdle = new Map<string, number>();
  private readonly deferred = new Map<string, PendingParentAlert>();
  private readonly idleSeqBySession = new Map<string, number>();
  private readonly busyAfterIdleSeq = new Map<string, number>();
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

  observe(delegation: MatterDelegation): void {
    if (this.isStopping()) return;
    if (!classifyParentEscalationRaisedBy(delegation)) {
      return;
    }
    const alerted = delegationEscalationAlertedRevision(delegation);
    if (alerted !== undefined && alerted >= delegation.escalationRevision) {
      return;
    }
    const now = Date.now();
    const existing = this.pending.get(delegation.id);
    const dueAt = existing?.dueAt ?? now + this.debounceMs;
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

  async recoverPending(): Promise<void> {
    if (this.isStopping()) return;
    const unalerted = await this.store.listUnalertedSystemEscalations();
    if (this.isStopping()) return;
    for (const d of unalerted) {
      this.observe(d);
    }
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
      },
      MAX_DEFERRED_ENTRIES,
    );
  }

  private deferVerified(items: readonly VerifiedParentAlert[]): void {
    for (const item of items) {
      this.deferEntry({
        delegationId: item.delegation.id,
        escalationRevision: item.delegation.escalationRevision,
        parentMatterId: item.parentMatter.id,
      });
    }
  }

  private async rollbackClaims(claimed: readonly ClaimedParentAlert[]): Promise<void> {
    if (this.closed) return;
    for (const { item, previousRevision } of claimed) {
      try {
        await this.store.releaseDelegationEscalationAlert(
          item.delegation.id,
          item.delegation.escalationRevision,
          previousRevision,
        );
      } catch (error) {
        this.host.log('warn', 'pier.matters.parent_escalation_rollback_failed', {
          delegationId: item.delegation.id,
          code: error instanceof PierError ? error.code : 'rollback_failed',
        });
      }
    }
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
      if (entry.parentMatterId && !activeCoordinatorMatters.has(entry.parentMatterId)) {
        continue;
      }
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

    const readyByParentCoord = new Map<string, VerifiedParentAlert[]>();
    for (const entry of entries) {
      if (this.isStopping()) return;
      const latest = await this.store.getDelegation(entry.delegationId);
      if (this.isStopping() || !latest) continue;
      const target = await resolveSingleHopParentTarget(this.store, latest);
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
        });
        continue;
      }

      const bucket = readyByParentCoord.get(parentCoordId);
      if (bucket) bucket.push(target);
      else readyByParentCoord.set(parentCoordId, [target]);
    }

    if (this.isStopping() || readyByParentCoord.size === 0) return;

    for (const [parentCoordId, rawBucket] of readyByParentCoord) {
      if (this.isStopping()) return;
      const batchSlice = rawBucket.slice(0, MAX_PARENT_ESCALATION_BATCH);
      this.deferVerified(rawBucket.slice(MAX_PARENT_ESCALATION_BATCH));

      if (isSupervisorBusy(this.options.getActivity(parentCoordId))) {
        this.deferVerified(batchSlice);
        continue;
      }

      // Final pre-send TOCTOU re-verification: discard delegations resolved/changed before send.
      const verified: VerifiedParentAlert[] = [];
      for (const item of batchSlice) {
        if (this.isStopping()) return;
        const fresh = await this.store.getDelegation(item.delegation.id);
        if (this.isStopping() || !fresh) continue;
        const freshTarget = await resolveSingleHopParentTarget(this.store, fresh);
        if (this.isStopping() || !freshTarget) continue;
        if (freshTarget.parentCoordinatorSessionId !== parentCoordId) {
          this.deferVerified([freshTarget]);
          continue;
        }
        verified.push(freshTarget);
      }
      if (this.isStopping() || verified.length === 0) continue;

      if (isSupervisorBusy(this.options.getActivity(parentCoordId))) {
        this.deferVerified(verified);
        continue;
      }

      // Atomic SQLite/PostgreSQL CAS claim before send so multi-instance/restart never double-alerts.
      const claimed: ClaimedParentAlert[] = [];
      for (const item of verified) {
        if (this.isStopping()) break;
        const res = await this.store.claimDelegationEscalationAlert(
          item.delegation.id,
          item.delegation.escalationRevision,
        );
        if (res.claimed) claimed.push({ item, previousRevision: res.previousRevision });
      }
      if (claimed.length === 0) continue;

      if (this.isStopping()) {
        await this.rollbackClaims(claimed);
        return;
      }

      const text = formatParentEscalationAlertEnvelope(
        claimed.map(({ item }) => ({
          delegationId: item.delegation.id,
          matterId: item.childMatter.id,
          matterTitle: item.childMatter.title,
          supervisorSessionId: item.delegation.supervisorSessionId,
          childSessionId: item.delegation.childSessionId,
          escalationRevision: item.delegation.escalationRevision,
          raisedBy: item.raisedByKind,
          goal: item.delegation.goal,
          reason:
            item.delegation.escalation?.reason ??
            item.delegation.lastSummary ??
            (item.raisedByKind === 'system' ? '系统阻断升级' : '子事项主动升级'),
        })),
      );
      const requestId = randomUUID();
      const seqBeforeSend = this.getIdleSeq(parentCoordId);
      try {
        await this.host.sendSystemMessage(parentCoordId, text, requestId);
        this.host.log('info', 'pier.matters.parent_escalation_alert_sent', {
          parentCoordinatorSessionId: parentCoordId,
          requestId,
          delegationCount: claimed.length,
          delegationIds: claimed.map((c) => c.item.delegation.id),
        });
      } catch (error) {
        const code = error instanceof PierError ? error.code : 'send_failed';
        this.host.log('warn', 'pier.matters.parent_escalation_alert_failed', {
          parentCoordinatorSessionId: parentCoordId,
          requestId,
          delegationCount: claimed.length,
          delegationIds: claimed.map((c) => c.item.delegation.id),
          code,
        });
        // Strict single-hop isolation: never bubble to grandparent, never create needs-human.
        // Only roll back CAS on definite pre-delivery transient busy/shutdown rejections.
        if (PRE_DELIVERY_ROLLBACK_CODES.has(code) && !this.closed) {
          await this.rollbackClaims(claimed);
          if (code === 'send_in_progress' && !this.isStopping()) {
            this.deferVerified(claimed.map((c) => c.item));
            const retryIdleSeq = this.getIdleSeq(parentCoordId);
            if (
              retryIdleSeq !== seqBeforeSend &&
              !this.hasBusySinceIdle(parentCoordId, retryIdleSeq) &&
              !isSupervisorBusy(this.options.getActivity(parentCoordId))
            ) {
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
            }
          }
        }
      }
    }
  }
}
