import {
  PierError,
  type Detail,
  type Operation,
  type QueuedMessage,
  type Receipt,
  type ReplySettings,
  type SendQueuedMessageNowIntent,
  type SendQueuedMessageNowResult,
  type TurnDelivery,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { HumanSendLifecycleEvent } from '@ai-pier/core/plugin';
import { parseRemote } from './device-hub.ts';
import type { DeviceHub } from './device-hub.ts';
import { FederatedService } from './federated-service.ts';
import type { ProviderStore } from './provider-store.ts';
import type { RoutingService } from './routing/service.ts';
import type { SessionDirectory } from './session-directory.ts';
import type { HubEventBus } from './storage/event-bus.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage, ReconciledOperationEvent } from './storage/types.ts';
import {
  effectiveQueueOperationId,
  effectiveQueuePrincipalId,
  effectiveQueueSubmissionId,
  toQueuedMessage,
  type CancelQueuedMessageOutcome,
  type EnqueueSessionMessageInput,
  type EnqueueSessionMessageResult,
  type SessionQueueStore,
  type StoredQueuedMessageRow,
} from './session-queue-types.ts';
import {
  dispatchQueuedRow,
  type QueuedDispatchDeps,
  extractNativeIdFromSessionId,
  isBusyActivityState,
  isDetailQueueable,
  projectQueueOntoDetail,
} from './session-queue-dispatch.ts';
import {
  applyReconciledOperationToQueue,
  notifySessionQueueChanged,
  probeSessionReadyForDrain,
  reconcileDispatchingRows,
} from './session-queue-recovery.ts';
import { sendQueuedMessageNow } from './session-queue-send-now.ts';

export {
  extractNativeIdFromSessionId,
  isBusyActivityState,
  isDetailQueueable,
  projectQueueOntoDetail,
};

const BACKSTOP_DRAIN_INTERVAL_MS = 2_000;
const HISTORY_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;
const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

export interface SessionQueueManagerDeps {
  resolveQueuedTarget?: QueuedDispatchDeps['resolveQueuedTarget'];
  acquireDeliveryAdmission?: QueuedDispatchDeps['acquireDeliveryAdmission'];
  store?: SessionQueueStore;
  service: PierService;
  hub?: DeviceHub;
  journal: JournalStorage;
  events: EventStorage;
  eventBus: HubEventBus;
  directory: SessionDirectory;
  providerStore: ProviderStore;
  routingService: RoutingService;
  enforceMessagePermissionCeiling(
    sessionId: string,
    settings: ReplySettings | undefined,
    delivery?: TurnDelivery,
  ): Promise<{ settings?: ReplySettings; permissionRevision?: number }>;
  applySendPromptContributors(input: {
    sessionId: string;
    text: string;
    requestId: string;
    pierMcp?: Detail['session']['pierMcp'];
    isHumanSend: boolean;
  }): Promise<{ text: string; onDelivered: Array<() => void | Promise<void>> }>;
  emitHumanSend(event: HumanSendLifecycleEvent): void;
  humanSendLifecycleListeners: ReadonlySet<(event: HumanSendLifecycleEvent) => void>;
  onSelectionApplied?(sessionId: string, settings: ReplySettings): void;
  readRecordedOperation(requestId: string): Promise<Operation>;
  onBrokerReconnected?: (listener: () => void) => () => void;
  isDraining(): boolean;
  log: {
    info(fields: Record<string, unknown>, msg: string): void;
    warn(fields: Record<string, unknown>, msg: string): void;
    error(fields: Record<string, unknown>, msg: string): void;
  };
}

export class SessionQueueManager {
  private readonly deps: SessionQueueManagerDeps;
  private readonly activeQueuedSessions = new Set<string>();
  private readonly activeAttempts = new Map<
    string,
    { attemptOperationId: string; attemptVersion?: number }
  >();
  private readonly drainingSessions = new Set<string>();
  private readonly scheduledTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unsubscribers: Array<() => void> = [];
  private backstopTimer?: ReturnType<typeof setInterval>;
  private pruneTimer?: ReturnType<typeof setInterval>;
  private started = false;
  private stopped = false;

  constructor(deps: SessionQueueManagerDeps) {
    this.deps = deps;
  }

  get enabled(): boolean {
    return Boolean(this.deps.store);
  }

  async start(): Promise<void> {
    if (this.started || this.stopped || !this.deps.store) return;
    this.started = true;

    await this.recoverDispatching();
    await this.refreshQueuedSessionSet();

    this.unsubscribers.push(
      this.deps.events.subscribe(({ event }) => {
        if (this.stopped || !event.sessionId) return;
        if (!this.activeQueuedSessions.has(event.sessionId)) return;
        if (
          event.type === 'session.activity' &&
          !isBusyActivityState(event.activity?.state) &&
          event.activity?.state !== 'unknown'
        ) {
          this.scheduleDrain(event.sessionId, 20);
        } else if (
          event.type === 'turn.completed' ||
          event.type === 'turn.failed' ||
          event.type === 'turn.interrupted' ||
          event.type === 'approval.resolved'
        ) {
          this.scheduleDrain(event.sessionId, 40);
        }
      }),
    );

    if (this.deps.journal.onOperationReconciled) {
      this.unsubscribers.push(
        this.deps.journal.onOperationReconciled((event) => {
          void this.handleOperationReconciled(event).catch(() => {});
        }),
      );
    }

    if (this.deps.hub) {
      this.unsubscribers.push(
        this.deps.hub.onDeviceStatusChange(({ deviceId, online }) => {
          if (!online || this.stopped) return;
          void this.reconcileDispatchingForDevice(deviceId).catch(() => {});
          const prefix = `device.${deviceId}.`;
          for (const sid of this.activeQueuedSessions) {
            if (sid.startsWith(prefix)) this.scheduleDrain(sid, 100);
          }
        }),
      );
    }

    if (this.deps.onBrokerReconnected) {
      this.unsubscribers.push(
        this.deps.onBrokerReconnected(() => {
          if (this.stopped) return;
          void this.reconcileDispatchingLocal().catch(() => {});
        }),
      );
    }

    this.unsubscribers.push(
      this.deps.eventBus.subscribe((message) => {
        if (this.stopped) return;
        if (
          message.type === 'event.appended' &&
          message.sessionId &&
          this.activeQueuedSessions.has(message.sessionId)
        ) {
          this.scheduleDrain(message.sessionId, 60);
        }
      }),
    );

    this.pruneTimer = setInterval(() => {
      if (!this.stopped && this.deps.store) {
        void this.deps.store.pruneHistory(HISTORY_RETENTION_MS).catch(() => {});
      }
    }, HISTORY_PRUNE_INTERVAL_MS);
    this.pruneTimer.unref?.();

    for (const sid of this.activeQueuedSessions) {
      this.scheduleDrain(sid, 50);
    }
    this.syncBackstopTimer();
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    for (const timer of this.scheduledTimers.values()) clearTimeout(timer);
    this.scheduledTimers.clear();
    if (this.backstopTimer) {
      clearInterval(this.backstopTimer);
      this.backstopTimer = undefined;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
  }

  async enqueue(
    input: EnqueueSessionMessageInput,
    options?: { skipAutoDrain?: boolean },
  ): Promise<{
    result: EnqueueSessionMessageResult;
    receipt: Receipt;
  }> {
    const store = this.deps.store;
    if (!store) {
      throw new PierError('queue_unavailable', '当前服务实例未启用持久消息队列。', 503);
    }
    const result = await store.enqueue(input);
    const nativeId = extractNativeIdFromSessionId(input.sessionId);

    if (result.row.status === 'delivered') {
      const replay = { clientMessageId: input.requestId, replayedFromQueue: true };
      if (result.row.payload.receipt) {
        return {
          result,
          receipt: { ...result.row.payload.receipt, ...replay },
        };
      }
      const attemptOpId = effectiveQueueOperationId(result.row);
      try {
        const op = await this.readAuthoritativeOperation(input.sessionId, attemptOpId);
        if (op?.state === 'completed' && op.receipt) {
          return { result, receipt: { ...op.receipt, ...replay } };
        }
      } catch {
        // Fall back to deterministic receipt only when operation record was pruned.
      }
      return {
        result,
        receipt: { nativeId, sessionId: input.sessionId, ...replay },
      };
    }

    if (!options?.skipAutoDrain) {
      this.activeQueuedSessions.add(result.row.sessionId);
      this.syncBackstopTimer();
    }

    if (!result.deduplicated) {
      await this.notifyQueueChanged(input.sessionId);
      if (!options?.skipAutoDrain) {
        this.scheduleDrain(input.sessionId, 50);
      }
    }

    return {
      result,
      receipt: {
        nativeId,
        sessionId: input.sessionId,
        queued: true,
        queuedId: result.row.id,
        queuePosition: Math.max(1, result.position),
        clientMessageId: input.requestId,
      },
    };
  }

  async listActive(sessionId: string): Promise<QueuedMessage[]> {
    if (!this.deps.store) return [];
    const rows = await this.deps.store.listActive(sessionId);
    return rows.map(toQueuedMessage);
  }

  async hasActive(sessionId: string): Promise<boolean> {
    if (!this.deps.store) return false;
    return this.deps.store.hasActive(sessionId);
  }

  async findByRequestId(requestId: string): Promise<StoredQueuedMessageRow | undefined> {
    if (!this.deps.store) return undefined;
    return this.deps.store.findByRequestId(requestId);
  }

  async findById(sessionId: string, id: string): Promise<StoredQueuedMessageRow | undefined> {
    if (!this.deps.store) return undefined;
    return this.deps.store.findById(sessionId, id);
  }

  async cancel(sessionId: string, queuedId: string): Promise<CancelQueuedMessageOutcome> {
    if (!this.deps.store) return 'not_found';
    const existing = await this.deps.store.findById(sessionId, queuedId);
    const outcome = await this.deps.store.cancel(sessionId, queuedId);
    if (outcome === 'cancelled') {
      if (existing?.payload.isHumanSend && this.deps.humanSendLifecycleListeners.size) {
        const principalId = effectiveQueuePrincipalId(existing);
        this.deps.emitHumanSend({
          sessionId,
          requestId: existing.requestId,
          submissionId: effectiveQueueSubmissionId(existing),
          ...(principalId && { principalId }),
          phase: 'failed',
          code: 'queue_cancelled',
        });
      }
      if (!(await this.deps.store.hasActive(sessionId))) {
        this.activeQueuedSessions.delete(sessionId);
        this.syncBackstopTimer();
      }
      await this.notifyQueueChanged(sessionId);
    }
    return outcome;
  }

  private buildDispatchDeps(store: SessionQueueStore) {
    return {
      store,
      service: this.deps.service,
      resolveQueuedTarget: this.deps.resolveQueuedTarget,
      acquireDeliveryAdmission: this.deps.acquireDeliveryAdmission,
      hub: this.deps.hub,
      journal: this.deps.journal,
      events: this.deps.events,
      providerStore: this.deps.providerStore,
      routingService: this.deps.routingService,
      enforceMessagePermissionCeiling: this.deps.enforceMessagePermissionCeiling,
      applySendPromptContributors: this.deps.applySendPromptContributors,
      emitHumanSend: this.deps.emitHumanSend,
      humanSendLifecycleListeners: this.deps.humanSendLifecycleListeners,
      onSelectionApplied: this.deps.onSelectionApplied,
      notifyQueueChanged: (sid: string) => this.notifyQueueChanged(sid),
      scheduleDrain: (sid: string, delay?: number) => this.scheduleDrain(sid, delay),
      log: this.deps.log,
    };
  }

  private trackActiveAttempt(row: StoredQueuedMessageRow): () => void {
    const entry = {
      attemptOperationId: effectiveQueueOperationId(row),
      attemptVersion: row.payload.attemptVersion,
    };
    this.activeAttempts.set(row.id, entry);
    return () => {
      if (this.activeAttempts.get(row.id) === entry) {
        this.activeAttempts.delete(row.id);
      }
    };
  }

  private isAttemptActiveInProcess(row: StoredQueuedMessageRow): boolean {
    const active = this.activeAttempts.get(row.id);
    if (!active) return false;
    return active.attemptVersion === row.payload.attemptVersion;
  }

  async sendNow(
    sessionId: string,
    queuedId: string,
    intent?: SendQueuedMessageNowIntent,
  ): Promise<SendQueuedMessageNowResult> {
    const store = this.deps.store;
    if (!store) {
      throw new PierError('queue_unavailable', '当前服务实例未启用持久消息队列。', 503);
    }
    return sendQueuedMessageNow(
      {
        ...this.buildDispatchDeps(store),
        hub: this.deps.hub,
        trackActiveAttempt: (row) => this.trackActiveAttempt(row),
        trackActiveSession: (sid) => {
          this.activeQueuedSessions.add(sid);
          this.syncBackstopTimer();
        },
        untrackIfEmpty: async (sid) => {
          if (!this.stopped && !(await store.hasActive(sid))) {
            this.activeQueuedSessions.delete(sid);
            this.syncBackstopTimer();
          }
        },
      },
      sessionId,
      queuedId,
      intent,
    );
  }

  async projectDetail(sessionId: string, detail: Detail): Promise<Detail> {
    return projectQueueOntoDetail(sessionId, detail, this.deps.store);
  }

  notifySessionIdleHint(sessionId: string): void {
    if (this.stopped || !this.deps.store) return;
    if (this.activeQueuedSessions.has(sessionId)) {
      this.scheduleDrain(sessionId, 30);
    }
  }

  scheduleDrain(sessionId: string, delayMs = 20): void {
    if (this.stopped || !this.deps.store || this.deps.isDraining()) return;
    if (this.scheduledTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.scheduledTimers.delete(sessionId);
      void this.drainSession(sessionId).catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.scheduledTimers.set(sessionId, timer);
  }

  private syncBackstopTimer(): void {
    if (this.stopped || !this.deps.store) return;
    if (this.activeQueuedSessions.size === 0) {
      if (this.backstopTimer) {
        clearInterval(this.backstopTimer);
        this.backstopTimer = undefined;
      }
      return;
    }
    if (!this.backstopTimer) {
      this.backstopTimer = setInterval(() => {
        if (this.stopped || this.deps.isDraining()) return;
        for (const sid of [...this.activeQueuedSessions]) {
          this.scheduleDrain(sid, 0);
        }
      }, BACKSTOP_DRAIN_INTERVAL_MS);
      this.backstopTimer.unref?.();
    }
  }

  private async refreshQueuedSessionSet(): Promise<void> {
    if (!this.deps.store) return;
    const [queuedIds, dispatchingIds] = await Promise.all([
      this.deps.store.listQueuedSessionIds(),
      this.deps.store.listDispatchingSessions(),
    ]);
    this.activeQueuedSessions.clear();
    for (const id of queuedIds) this.activeQueuedSessions.add(id);
    for (const id of dispatchingIds) this.activeQueuedSessions.add(id);
    this.syncBackstopTimer();
  }

  private async readAuthoritativeOperation(
    sessionId: string,
    requestId: string,
  ): Promise<Operation | undefined> {
    if (this.deps.service instanceof FederatedService && parseRemote(sessionId)) {
      return await this.deps.service.remoteOperation(requestId);
    }
    try {
      return await this.deps.journal.operation(requestId);
    } catch (error) {
      if (error instanceof PierError && error.code === 'operation_not_found') return undefined;
      throw error;
    }
  }

  private async syncActiveSession(sid: string, options: { scheduleAfter: boolean }): Promise<void> {
    const store = this.deps.store;
    if (!store) return;
    if (await store.hasActive(sid)) {
      this.activeQueuedSessions.add(sid);
      this.syncBackstopTimer();
      if (options.scheduleAfter) this.scheduleDrain(sid, 40);
    } else if (this.activeQueuedSessions.delete(sid)) {
      this.syncBackstopTimer();
    }
  }

  private async reconcileRows(
    rows: StoredQueuedMessageRow[],
    options: {
      scheduleAfter: boolean;
      respectClaimLease?: boolean;
      deferWithinClaimLease?: boolean;
    },
  ): Promise<void> {
    const store = this.deps.store;
    if (!store || !rows.length) return;
    await reconcileDispatchingRows(
      {
        store,
        readAuthoritativeOperation: (sid, reqId) => this.readAuthoritativeOperation(sid, reqId),
        isAttemptActiveInProcess: (row) => this.isAttemptActiveInProcess(row),
        isStopped: () => this.stopped,
        notifyQueueChanged: (sid) => this.notifyQueueChanged(sid),
        syncActiveSession: (sid, syncOpts) => this.syncActiveSession(sid, syncOpts),
        log: this.deps.log,
      },
      rows,
      options,
    );
  }

  private async recoverDispatching(): Promise<void> {
    const store = this.deps.store;
    if (!store) return;
    await this.reconcileRows(await store.listDispatching(), {
      scheduleAfter: false,
      respectClaimLease: Boolean(store.sharedMultiInstance),
    });
  }

  async reconcileDispatchingForDevice(deviceId: string): Promise<void> {
    const store = this.deps.store;
    if (!store || this.stopped) return;
    await this.reconcileRows(await store.listDispatchingForDevice(deviceId), {
      scheduleAfter: true,
      respectClaimLease: true,
    });
  }

  async reconcileDispatchingLocal(): Promise<void> {
    const store = this.deps.store;
    if (!store || this.stopped) return;
    const rows = (await store.listDispatching()).filter((row) => !parseRemote(row.sessionId));
    await this.reconcileRows(rows, { scheduleAfter: true, respectClaimLease: true });
  }

  private async reconcileDispatchingForSession(sessionId: string): Promise<void> {
    const store = this.deps.store;
    if (!store || this.stopped) return;
    const rows = await store.listDispatchingForSession(sessionId);
    if (!rows.length) return;
    await this.reconcileRows(rows, {
      scheduleAfter: false,
      respectClaimLease: true,
      deferWithinClaimLease: true,
    });
  }

  private async handleOperationReconciled(event: ReconciledOperationEvent): Promise<void> {
    const store = this.deps.store;
    if (!store) return;
    await applyReconciledOperationToQueue(
      {
        store,
        isStopped: () => this.stopped,
        notifyQueueChanged: (sid) => this.notifyQueueChanged(sid),
        syncActiveSession: (sid, syncOpts) => this.syncActiveSession(sid, syncOpts),
      },
      event,
    );
  }

  async notifyQueueChanged(sessionId: string): Promise<void> {
    if (this.stopped) return;
    await notifySessionQueueChanged(this.deps, sessionId);
  }

  private async canDrainNow(sessionId: string): Promise<{ ready: boolean; detail?: Detail }> {
    if (this.stopped || this.deps.isDraining()) return { ready: false };
    return probeSessionReadyForDrain(this.deps, sessionId);
  }

  private async drainSession(sessionId: string): Promise<void> {
    const store = this.deps.store;
    if (!store || this.stopped || this.deps.isDraining()) return;
    if (this.drainingSessions.has(sessionId)) return;

    this.drainingSessions.add(sessionId);
    try {
      await this.reconcileDispatchingForSession(sessionId);
      const probe = await this.canDrainNow(sessionId);
      if (!probe.ready) return;

      const claimed = await store.claimNext(sessionId);
      if (!claimed) return;

      const releaseAttempt = this.trackActiveAttempt(claimed);
      try {
        await this.notifyQueueChanged(sessionId);
        await dispatchQueuedRow(this.buildDispatchDeps(store), claimed, probe.detail);
      } finally {
        releaseAttempt();
      }
    } finally {
      this.drainingSessions.delete(sessionId);
      if (!this.stopped && this.deps.store && !(await this.deps.store.hasActive(sessionId))) {
        this.activeQueuedSessions.delete(sessionId);
        this.syncBackstopTimer();
      }
    }
  }
}

export { createServerSessionQueue } from './server/message-queue-helpers.ts';
