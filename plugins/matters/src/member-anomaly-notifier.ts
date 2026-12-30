import { randomUUID } from 'node:crypto';
import {
  PierError,
  type Activity,
  type PierEvent,
  type Session,
  type SessionTurnFailure,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { isTransientCallbackFailure } from './callback-errors.ts';
import { isSupervisorBusy } from './child-round.ts';
import {
  formatFailureMetadataDigest,
  formatMemberAnomalyBatchEnvelope,
  type MemberAnomalyKind,
} from './member-anomaly-format.ts';
import {
  makeDebounceKey,
  MemberAnomalyBuffers,
  type PendingMemberAnomaly,
  type ReadyMemberAnomaly,
  type TrustedIdleContext,
} from './member-anomaly-state.ts';
import type { MattersStoreLike } from './store-types.ts';

export {
  formatMemberAnomalyBatchEnvelope,
  formatMemberAnomalyEnvelope,
  type MemberAnomalyEnvelopeInput,
  type MemberAnomalyKind,
} from './member-anomaly-format.ts';

export const DEFAULT_MEMBER_ANOMALY_DEBOUNCE_MS = 10_000;

export interface MemberAnomalyNotifierOptions {
  debounceMs?: number;
  maxDedupeEntries?: number;
  maxPendingEntries?: number;
  getActivity(sessionId: string): Activity | undefined;
  getCachedFailure?(sessionId: string): SessionTurnFailure | undefined;
  stopped(): boolean;
}

/**
 * Lightweight, strictly guarded notifier for unmanaged active matter members (`role === 'member'`,
 * `workState === 'active'`, `focused !== false`, no open delegation in that matter) experiencing
 * live `turn.failed` or `turn.interrupted` native runtime events.
 *
 * Guarantees:
 * - Zero cold-start replay: only invoked on live `engine.handleEvent`, never `handleTerminalReplayEvent`.
 * - Strict `(matterId, sessionId)` isolation across multi-matter bindings.
 * - Strict mutual exclusion with open delegations (`onlyOpen: true`).
 * - Post-catalog TOCTOU re-verification + coordinator catalog existence & non-archived checks.
 * - Coordinator-agnostic `(matterId, sessionId)` deferred queue + monotonic `idleSeqBySession` race guard.
 * - Per-matter coalesced debounce scheduler + single-flight flushing so concurrent member failures
 *   share one `listSessions()` call and deliver one batched `<pier-matter-events>` per coordinator.
 * - Bounded capacities on all internal maps/queues; zero leaked timers or late sends after `close()`.
 */
export class MemberAnomalyNotifier {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly options: MemberAnomalyNotifierOptions;
  private readonly debounceMs: number;
  private readonly buffers: MemberAnomalyBuffers;
  private flushTimer: NodeJS.Timeout | undefined;
  private flushTimerDueAt: number | undefined;
  private flushing: Promise<void> | undefined;
  private closed = false;

  constructor(
    store: MattersStoreLike,
    host: PierPluginServerHost,
    options: MemberAnomalyNotifierOptions,
  ) {
    this.store = store;
    this.host = host;
    this.options = options;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_MEMBER_ANOMALY_DEBOUNCE_MS);
    this.buffers = new MemberAnomalyBuffers({
      maxDedupeEntries: options.maxDedupeEntries,
      maxPendingEntries: options.maxPendingEntries,
    });
  }

  hasPendingTimers(): boolean {
    return this.flushTimer !== undefined;
  }

  deferredCount(): number {
    return this.buffers.deferred.size;
  }

  close(): void {
    this.closed = true;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
      this.flushTimerDueAt = undefined;
    }
    this.buffers.clear();
  }

  onSupervisorBusy(sessionId: string): void {
    if (this.isStopped() || !sessionId) return;
    this.buffers.markSupervisorBusy(sessionId);
  }

  private isStopped(): boolean {
    return this.closed || this.options.stopped();
  }

  private async resolveActiveCoordinator(
    matterId: string,
    excludeSessionId: string,
  ): Promise<string | undefined> {
    const bindings = await this.store.listBindings(matterId);
    const coordinator = bindings.find(
      (b) =>
        b.role === 'coordinator' &&
        b.workState === 'active' &&
        !b.handedOverTo &&
        b.sessionId !== excludeSessionId,
    );
    return coordinator?.sessionId;
  }

  async observe(event: PierEvent): Promise<void> {
    if (this.isStopped()) return;
    if (event.type !== 'turn.failed' && event.type !== 'turn.interrupted') return;
    const sessionId = event.sessionId;
    if (!sessionId) return;

    const eventKind: MemberAnomalyKind =
      event.type === 'turn.failed' ? 'member_failed' : 'member_interrupted';
    const bindings = await this.store.sessionBindings(sessionId);
    if (this.isStopped() || bindings.length === 0) return;

    for (const binding of bindings) {
      if (this.isStopped()) return;
      if (
        binding.role !== 'member' ||
        binding.workState !== 'active' ||
        binding.focused === false
      ) {
        continue;
      }
      const matter = await this.store.getMatter(binding.matterId);
      if (this.isStopped()) return;
      if (!matter || matter.status !== 'active' || !matter.policy.autoWakeSupervisors) {
        continue;
      }
      // Strict mutual exclusion with managed delegation callbacks in this exact (matterId, sessionId).
      const openDelegations = await this.store.listDelegations({
        matterId: binding.matterId,
        childSessionId: sessionId,
        onlyOpen: true,
      });
      if (this.isStopped() || openDelegations.length > 0) {
        continue;
      }
      const coordinatorId = await this.resolveActiveCoordinator(binding.matterId, sessionId);
      if (this.isStopped()) return;
      if (!coordinatorId) {
        this.host.log('debug', 'pier.matters.member_anomaly_no_coordinator', {
          matterId: binding.matterId,
          sessionId,
          eventKind,
        });
        continue;
      }

      const dedupeToken = event.turnId ?? event.requestId;
      if (dedupeToken) {
        const dedupeKey = `${binding.matterId}\0${sessionId}\0${eventKind}\0${dedupeToken}`;
        if (!this.buffers.rememberDedupeKey(dedupeKey)) {
          continue;
        }
      }

      const debounceKey = makeDebounceKey(binding.matterId, sessionId);
      const existing = this.buffers.pending.get(debounceKey);
      const nextEntry: PendingMemberAnomaly = {
        matterId: binding.matterId,
        sessionId,
        eventKind,
        turnId: event.turnId,
        requestId: event.requestId,
        lastFailure:
          eventKind === 'member_failed'
            ? (event.lastFailure ?? this.options.getCachedFailure?.(sessionId))
            : undefined,
        observedAt: event.observedAt,
        coalescedCount: (existing?.coalescedCount ?? 0) + 1,
      };
      this.buffers.upsertPending(nextEntry, Date.now() + this.debounceMs);
      this.scheduleNextFlush();
    }
  }

  private scheduleNextFlush(): void {
    if (this.isStopped()) return;
    let earliest: number | undefined;
    for (const dueAt of this.buffers.matterDueAt.values()) {
      if (earliest === undefined || dueAt < earliest) earliest = dueAt;
    }
    if (earliest === undefined) {
      if (this.flushTimer !== undefined) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
        this.flushTimerDueAt = undefined;
      }
      return;
    }
    if (
      this.flushTimer !== undefined &&
      this.flushTimerDueAt !== undefined &&
      this.flushTimerDueAt <= earliest
    ) {
      return;
    }
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
    }
    const delayMs = Math.max(0, earliest - Date.now());
    this.flushTimerDueAt = earliest;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushTimerDueAt = undefined;
      this.flushDueMatters();
    }, delayMs);
    this.flushTimer.unref();
  }

  private flushDueMatters(): void {
    if (this.isStopped()) return;
    const now = Date.now();
    const readyMatters = new Set<string>();
    for (const [matterId, dueAt] of this.buffers.matterDueAt) {
      if (dueAt <= now) {
        readyMatters.add(matterId);
        this.buffers.matterDueAt.delete(matterId);
      }
    }
    const batch: PendingMemberAnomaly[] = [];
    for (const [key, entry] of this.buffers.pending) {
      if (!readyMatters.has(entry.matterId)) continue;
      this.buffers.pending.delete(key);
      const priorDeferred = this.buffers.deferred.get(key);
      if (priorDeferred) {
        this.buffers.deferred.delete(key);
        batch.push({
          ...entry,
          coalescedCount: priorDeferred.coalescedCount + entry.coalescedCount,
        });
      } else {
        batch.push(entry);
      }
    }
    this.scheduleNextFlush();
    if (batch.length === 0) return;
    void this.enqueueDelivery(batch).catch((error) => {
      if (!this.isStopped()) {
        this.host.log('warn', 'pier.matters.member_anomaly_flush_failed', {
          entryCount: batch.length,
          code: error instanceof PierError ? error.code : 'flush_failed',
        });
      }
    });
  }

  async onSupervisorIdle(idleSessionId: string): Promise<void> {
    if (this.isStopped()) return;
    if (isSupervisorBusy(this.options.getActivity(idleSessionId))) return;
    // Synchronously bump the monotonic idle sequence BEFORE any await so concurrent
    // in-flight catalog lookups immediately detect stale `busy` snapshots.
    const idleSeq = this.buffers.bumpIdleSeq(idleSessionId);
    this.buffers.busyAfterIdleSeq.delete(idleSessionId);
    await this.flushDeferredForSupervisor(idleSessionId, idleSeq);
  }

  private async flushDeferredForSupervisor(idleSessionId: string, idleSeq: number): Promise<void> {
    if (this.isStopped() || this.buffers.deferred.size === 0) return;
    if (
      this.buffers.hasBusySinceIdle(idleSessionId, idleSeq) ||
      isSupervisorBusy(this.options.getActivity(idleSessionId))
    ) {
      return;
    }

    const bindings = await this.store.sessionBindings(idleSessionId);
    if (this.isStopped()) return;
    if (
      this.buffers.hasBusySinceIdle(idleSessionId, idleSeq) ||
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

    const matched: PendingMemberAnomaly[] = [];
    for (const [key, entry] of this.buffers.deferred) {
      if (!activeCoordinatorMatters.has(entry.matterId)) continue;
      this.buffers.deferred.delete(key);
      matched.push(entry);
    }
    if (matched.length === 0) return;
    await this.enqueueDelivery(matched, { sessionId: idleSessionId, idleSeq });
  }

  private enqueueDelivery(
    entries: readonly PendingMemberAnomaly[],
    trustedIdleSession?: TrustedIdleContext,
  ): Promise<void> {
    if (this.isStopped() || entries.length === 0) return Promise.resolve();
    this.buffers.enqueue(entries, trustedIdleSession);
    if (!this.flushing) {
      this.flushing = this.drainDeliveryQueue();
    }
    return this.flushing;
  }

  private async drainDeliveryQueue(): Promise<void> {
    try {
      while (!this.isStopped() && this.buffers.queuedEntries.size > 0) {
        const batch = [...this.buffers.queuedEntries.values()];
        this.buffers.queuedEntries.clear();
        const trustedIdleBySession =
          this.buffers.queuedTrustedIdle.size > 0
            ? new Map(this.buffers.queuedTrustedIdle)
            : undefined;
        this.buffers.queuedTrustedIdle.clear();
        await this.deliverEntries(batch, trustedIdleBySession);
      }
    } finally {
      this.flushing = undefined;
    }
  }

  private async deliverEntries(
    entries: readonly PendingMemberAnomaly[],
    trustedIdleBySession?: ReadonlyMap<string, number>,
  ): Promise<void> {
    if (this.isStopped() || entries.length === 0) return;

    // Capture monotonic idle sequence BEFORE awaiting catalog so an `onSupervisorIdle`
    // arriving during `listSessions()` invalidates stale `busy` snapshots.
    const idleSeqBeforeList = new Map(this.buffers.idleSeqBySession);
    let sessionsById: Map<string, Session>;
    try {
      const listed = await this.host.listSessions();
      if (this.isStopped()) return;
      sessionsById = new Map(listed.sessions.map((s) => [s.id, s]));
    } catch (error) {
      if (this.isStopped()) return;
      const code = error instanceof PierError ? error.code : 'catalog_failed';
      this.host.log('warn', 'pier.matters.member_anomaly_catalog_unavailable', {
        entryCount: entries.length,
        code,
      });
      return;
    }
    if (this.isStopped()) return;

    // Perform ALL final eligibility & guard checks AFTER `await host.listSessions()`
    // to eliminate TOCTOU races (member marked done/archived, delegation opened, matter closed,
    // coordinator handed over, or coordinator missing/archived in catalog).
    const readyByCoordinator = new Map<string, ReadyMemberAnomaly[]>();
    const matterCache = new Map<string, Awaited<ReturnType<MattersStoreLike['getMatter']>>>();

    for (const entry of entries) {
      if (this.isStopped()) return;
      const binding = await this.store.getBinding(entry.sessionId, entry.matterId);
      if (this.isStopped()) return;
      if (
        !binding ||
        binding.role !== 'member' ||
        binding.workState !== 'active' ||
        binding.focused === false
      ) {
        continue;
      }
      let matter: Awaited<ReturnType<MattersStoreLike['getMatter']>>;
      if (matterCache.has(entry.matterId)) {
        matter = matterCache.get(entry.matterId);
      } else {
        matter = await this.store.getMatter(entry.matterId);
        if (this.isStopped()) return;
        matterCache.set(entry.matterId, matter);
      }
      if (!matter || matter.status !== 'active' || !matter.policy.autoWakeSupervisors) {
        continue;
      }
      const openDelegations = await this.store.listDelegations({
        matterId: entry.matterId,
        childSessionId: entry.sessionId,
        onlyOpen: true,
      });
      if (this.isStopped()) return;
      if (openDelegations.length > 0) {
        continue;
      }
      const coordinatorSessionId = await this.resolveActiveCoordinator(
        entry.matterId,
        entry.sessionId,
      );
      if (this.isStopped()) return;
      if (!coordinatorSessionId) {
        this.host.log('debug', 'pier.matters.member_anomaly_no_coordinator', {
          matterId: entry.matterId,
          sessionId: entry.sessionId,
          eventKind: entry.eventKind,
        });
        continue;
      }

      const liveCoordinator = sessionsById.get(coordinatorSessionId);
      if (!liveCoordinator || liveCoordinator.archived === true) {
        this.host.log('warn', 'pier.matters.member_anomaly_coordinator_unavailable', {
          matterId: entry.matterId,
          sessionId: entry.sessionId,
          coordinatorSessionId,
          reason: !liveCoordinator ? 'missing_in_catalog' : 'archived',
        });
        continue;
      }

      const seqBefore = idleSeqBeforeList.get(coordinatorSessionId) ?? 0;
      const currentIdleSeq = this.buffers.getIdleSeq(coordinatorSessionId);
      const idleArrivedDuringList = currentIdleSeq !== seqBefore;
      const trustedIdleSeq = trustedIdleBySession?.get(coordinatorSessionId);
      const matchesTrustedIdle = trustedIdleSeq !== undefined && currentIdleSeq >= trustedIdleSeq;
      const busySinceLatestIdle = this.buffers.hasBusySinceIdle(
        coordinatorSessionId,
        currentIdleSeq,
      );
      const cachedActivity = this.options.getActivity(coordinatorSessionId);
      const trustLiveIdle = (matchesTrustedIdle || idleArrivedDuringList) && !busySinceLatestIdle;
      const supervisorBusy = trustLiveIdle
        ? isSupervisorBusy(cachedActivity)
        : isSupervisorBusy(cachedActivity) || isSupervisorBusy(liveCoordinator.activity);
      if (supervisorBusy) {
        this.buffers.deferEntry(entry);
        continue;
      }

      const childSession = sessionsById.get(entry.sessionId);
      const effectiveFailure =
        entry.eventKind === 'member_failed'
          ? (entry.lastFailure ??
            childSession?.lastFailure ??
            this.options.getCachedFailure?.(entry.sessionId))
          : undefined;
      const digest =
        entry.eventKind === 'member_failed'
          ? effectiveFailure
            ? formatFailureMetadataDigest(effectiveFailure)
            : '本轮执行失败'
          : '本轮已被人工中断';

      const readyItem: ReadyMemberAnomaly = {
        entry,
        matterTitle: matter.title,
        sessionTitle: childSession?.title || entry.sessionId,
        digest,
        lastFailure: effectiveFailure,
      };
      const bucket = readyByCoordinator.get(coordinatorSessionId);
      if (bucket) bucket.push(readyItem);
      else readyByCoordinator.set(coordinatorSessionId, [readyItem]);
    }

    if (this.isStopped() || readyByCoordinator.size === 0) return;

    // Coalesce all ready items for the same coordinator into a single `<pier-matter-events>`
    // delivery so back-to-back sends never self-preempt.
    for (const [coordinatorSessionId, readyItems] of readyByCoordinator) {
      if (this.isStopped()) return;
      if (isSupervisorBusy(this.options.getActivity(coordinatorSessionId))) {
        for (const item of readyItems) this.buffers.deferEntry(item.entry);
        continue;
      }

      const text = formatMemberAnomalyBatchEnvelope(
        readyItems.map((item) => ({
          eventKind: item.entry.eventKind,
          matterId: item.entry.matterId,
          matterTitle: item.matterTitle,
          sessionId: item.entry.sessionId,
          sessionTitle: item.sessionTitle,
          digest: item.digest,
          lastFailure: item.lastFailure,
          coalescedCount: item.entry.coalescedCount,
        })),
      );
      const requestId = randomUUID();
      const seqBeforeSend = this.buffers.getIdleSeq(coordinatorSessionId);
      try {
        await this.host.sendSystemMessage(coordinatorSessionId, text, requestId);
        if (this.isStopped()) return;
        this.host.log('info', 'pier.matters.member_anomaly_notified', {
          coordinatorSessionId,
          requestId,
          eventCount: readyItems.length,
          matterIds: [...new Set(readyItems.map((item) => item.entry.matterId))],
          sessionIds: readyItems.map((item) => item.entry.sessionId),
        });
      } catch (error) {
        if (this.isStopped()) return;
        const code = error instanceof PierError ? error.code : 'send_failed';
        this.host.log('warn', 'pier.matters.member_anomaly_send_failed', {
          coordinatorSessionId,
          requestId,
          eventCount: readyItems.length,
          code,
        });
        if (isTransientCallbackFailure(code)) {
          for (const item of readyItems) this.buffers.deferEntry(item.entry);
          // If the coordinator became idle while this transient rejection was in flight,
          // schedule an immediate microtask re-check carrying that observed idleSeq so
          // stale `running` catalog snapshots cannot re-strand entries in `deferred`.
          const retryIdleSeq = this.buffers.getIdleSeq(coordinatorSessionId);
          if (
            retryIdleSeq !== seqBeforeSend &&
            !this.buffers.hasBusySinceIdle(coordinatorSessionId, retryIdleSeq) &&
            !isSupervisorBusy(this.options.getActivity(coordinatorSessionId))
          ) {
            queueMicrotask(() => {
              if (!this.isStopped()) {
                void this.flushDeferredForSupervisor(coordinatorSessionId, retryIdleSeq).catch(
                  (retryError) => {
                    if (!this.isStopped()) {
                      this.host.log('warn', 'pier.matters.member_anomaly_retry_failed', {
                        coordinatorSessionId,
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
