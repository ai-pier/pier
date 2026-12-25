import {
  PierError,
  type Detail,
  type Operation,
  type QueuedMessage,
  type Receipt,
  type ReplySettings,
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
import type { EventSessionScope, EventStorage } from './storage/event-types.ts';
import type { JournalStorage, ReconciledOperationEvent } from './storage/types.ts';
import {
  effectiveQueueOperationId,
  toQueuedMessage,
  type CancelQueuedMessageOutcome,
  type EnqueueSessionMessageInput,
  type EnqueueSessionMessageResult,
  type SessionQueueStore,
  type StoredQueuedMessageRow,
} from './session-queue-types.ts';
import {
  dispatchQueuedRow,
  extractNativeIdFromSessionId,
  isBusyActivityState,
  isDetailQueueable,
  isDetailReadyForDrain,
  projectQueueOntoDetail,
} from './session-queue-dispatch.ts';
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
  readRecordedOperation(requestId: string): Promise<Operation>;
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
          const prefix = `device.${deviceId}.`;
          for (const sid of this.activeQueuedSessions) {
            if (sid.startsWith(prefix)) this.scheduleDrain(sid, 100);
          }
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

  async enqueue(input: EnqueueSessionMessageInput): Promise<{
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
      try {
        const op = await this.readAuthoritativeOperation(input.sessionId, input.requestId);
        if (op?.state === 'completed' && op.receipt) {
          return { result, receipt: op.receipt };
        }
      } catch {
        // Fall back to deterministic receipt when operation record was pruned.
      }
      return {
        result,
        receipt: {
          nativeId,
          sessionId: input.sessionId,
          clientMessageId: input.requestId,
        },
      };
    }

    this.activeQueuedSessions.add(input.sessionId);
    this.syncBackstopTimer();

    if (!result.deduplicated) {
      await this.notifyQueueChanged(input.sessionId);
      this.scheduleDrain(input.sessionId, 50);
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
        this.deps.emitHumanSend({
          sessionId,
          requestId: existing.requestId,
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
      journal: this.deps.journal,
      events: this.deps.events,
      providerStore: this.deps.providerStore,
      routingService: this.deps.routingService,
      enforceMessagePermissionCeiling: this.deps.enforceMessagePermissionCeiling,
      applySendPromptContributors: this.deps.applySendPromptContributors,
      emitHumanSend: this.deps.emitHumanSend,
      humanSendLifecycleListeners: this.deps.humanSendLifecycleListeners,
      notifyQueueChanged: (sid: string) => this.notifyQueueChanged(sid),
      scheduleDrain: (sid: string, delay?: number) => this.scheduleDrain(sid, delay),
      log: this.deps.log,
    };
  }

  async sendNow(sessionId: string, queuedId: string): Promise<SendQueuedMessageNowResult> {
    const store = this.deps.store;
    if (!store) {
      throw new PierError('queue_unavailable', '当前服务实例未启用持久消息队列。', 503);
    }
    return sendQueuedMessageNow(
      {
        ...this.buildDispatchDeps(store),
        hub: this.deps.hub,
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
    const ids = await this.deps.store.listQueuedSessionIds();
    this.activeQueuedSessions.clear();
    for (const id of ids) this.activeQueuedSessions.add(id);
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

  private async recoverDispatching(): Promise<void> {
    const store = this.deps.store;
    if (!store) return;
    const stuck = await store.listDispatching();
    for (const row of stuck) {
      const opId = effectiveQueueOperationId(row);
      try {
        const op = await this.readAuthoritativeOperation(row.sessionId, opId);
        if (!op) {
          await store.requeue(row.id);
        } else if (op.state === 'completed') {
          await store.markDelivered(row.id);
        } else if (op.state === 'unknown') {
          await store.markFailed(
            row.id,
            op.error?.code ?? 'delivery_unknown',
            op.error?.message ?? '重启恢复时发现该投递状态未确认，为防重复已停止自动重发。',
          );
        } else if (op.state === 'failed') {
          await store.markFailed(
            row.id,
            op.error?.code ?? 'send_failed',
            op.error?.message ?? '排队消息投递失败。',
          );
        }
      } catch (error) {
        this.deps.log.warn(
          {
            sessionId: row.sessionId,
            queuedId: row.id,
            operationId: opId,
            code: error instanceof PierError ? error.code : 'queue_recovery_failed',
          },
          'pier.queue.recovery_check_failed',
        );
      }
    }
  }

  private async handleOperationReconciled(event: ReconciledOperationEvent): Promise<void> {
    const store = this.deps.store;
    if (!store || this.stopped || event.kind !== 'message') return;
    let row = await store.findByRequestId(event.requestId);
    if (!row) {
      const dispatching = await store.listDispatching();
      row = dispatching.find((item) => item.payload.activeRequestId === event.requestId);
    }
    if (row && row.status === 'dispatching') {
      if (event.outcome.state === 'completed') {
        await store.markDelivered(row.id);
      } else {
        await store.markFailed(row.id, event.outcome.error.code, event.outcome.error.message);
      }
      await this.notifyQueueChanged(row.sessionId);
    }
    if (this.activeQueuedSessions.has(event.sessionId)) {
      this.scheduleDrain(event.sessionId, 40);
    }
  }

  private async resolveScope(sessionId: string): Promise<EventSessionScope | undefined> {
    const tracked = await this.deps.events.trackedScope(sessionId);
    if (tracked) return tracked;
    const remote = parseRemote(sessionId);
    if (remote && this.deps.hub) {
      const found = (await this.deps.hub.store.get(remote.device))?.sessions.find(
        (s) => s.id === remote.session,
      );
      if (found) return { id: sessionId, agent: found.agent, cwd: found.cwd };
    }
    try {
      const list = await this.deps.directory.read();
      const found = list.sessions.find((s) => s.id === sessionId);
      if (found) return { id: sessionId, agent: found.agent, cwd: found.cwd };
    } catch {
      // Ignore directory read errors during best-effort capability notification.
    }
    if (!remote) {
      try {
        return await this.deps.service.resolveObservedScope(sessionId);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  async notifyQueueChanged(sessionId: string): Promise<void> {
    if (this.stopped) return;
    try {
      const queuedCount = this.deps.store
        ? (await this.deps.store.listActive(sessionId)).length
        : 0;
      await this.deps.events.notifyDirectoryChange();
      void this.deps.eventBus
        .publish({ type: 'session.queue.changed', sessionId, queuedCount })
        .catch(() => {});
      if (this.deps.events.notifySessionCapabilities) {
        const scope = await this.resolveScope(sessionId);
        if (scope) {
          await this.deps.events.notifySessionCapabilities(scope);
        }
      }
    } catch (error) {
      this.deps.log.warn(
        {
          sessionId,
          code: error instanceof PierError ? error.code : 'queue_notify_failed',
        },
        'pier.queue.notify_failed',
      );
    }
  }

  private async canDrainNow(sessionId: string): Promise<{ ready: boolean; detail?: Detail }> {
    if (this.stopped || this.deps.isDraining()) return { ready: false };
    if (await this.deps.journal.hasActiveSend?.(sessionId)) return { ready: false };
    try {
      const detail = await this.deps.service.read(sessionId, {
        recentTurns: 1,
        toolBodies: 'on-demand',
      });
      return { ready: isDetailReadyForDrain(detail), detail };
    } catch (error) {
      if (error instanceof PierError && error.code === 'device_offline') return { ready: false };
      if (error instanceof PierError && error.code === 'session_not_found') return { ready: true };
      return { ready: false };
    }
  }

  private async drainSession(sessionId: string): Promise<void> {
    const store = this.deps.store;
    if (!store || this.stopped || this.deps.isDraining()) return;
    if (this.drainingSessions.has(sessionId)) return;

    this.drainingSessions.add(sessionId);
    try {
      const probe = await this.canDrainNow(sessionId);
      if (!probe.ready) return;

      const claimed = await store.claimNext(sessionId);
      if (!claimed) {
        if (!(await store.hasActive(sessionId))) {
          this.activeQueuedSessions.delete(sessionId);
          this.syncBackstopTimer();
        }
        return;
      }

      await this.notifyQueueChanged(sessionId);
      await dispatchQueuedRow(this.buildDispatchDeps(store), claimed, probe.detail);
    } finally {
      this.drainingSessions.delete(sessionId);
      if (!this.stopped && this.deps.store && !(await this.deps.store.hasActive(sessionId))) {
        this.activeQueuedSessions.delete(sessionId);
        this.syncBackstopTimer();
      }
    }
  }
}

export function createServerSessionQueue(
  hooks: Pick<
    import('./server.ts').HookContext,
    | 'service'
    | 'hub'
    | 'journal'
    | 'events'
    | 'eventBus'
    | 'directory'
    | 'providerStore'
    | 'enforceMessagePermissionCeiling'
    | 'applySendPromptContributors'
    | 'emitHumanSend'
    | 'humanSendLifecycleListeners'
    | 'readRecordedOperation'
    | 'isDraining'
    | 'app'
  >,
  routingService: RoutingService,
): SessionQueueManager {
  return new SessionQueueManager({
    store: hooks.journal.sessionQueue,
    service: hooks.service,
    hub: hooks.hub,
    journal: hooks.journal,
    events: hooks.events,
    eventBus: hooks.eventBus,
    directory: hooks.directory,
    providerStore: hooks.providerStore,
    routingService,
    enforceMessagePermissionCeiling: (sid, settings, delivery) =>
      hooks.enforceMessagePermissionCeiling(sid, settings, delivery),
    applySendPromptContributors: hooks.applySendPromptContributors,
    emitHumanSend: hooks.emitHumanSend,
    humanSendLifecycleListeners: hooks.humanSendLifecycleListeners,
    readRecordedOperation: hooks.readRecordedOperation,
    isDraining: hooks.isDraining,
    log: hooks.app.log,
  });
}
