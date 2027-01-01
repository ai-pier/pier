import { PierError, type Detail, type Operation } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { parseRemote, type DeviceHub } from './device-hub.ts';
import { isDetailReadyForDrain, type QueuedDispatchDeps } from './session-queue-dispatch.ts';
import type { SessionDirectory } from './session-directory.ts';
import type { EventSessionScope, EventStorage } from './storage/event-types.ts';
import type { JournalStorage, ReconciledOperationEvent } from './storage/types.ts';
import {
  effectiveQueueOperationId,
  toQueuedMessage,
  type SessionQueueStore,
  type StoredQueuedMessageRow,
} from './session-queue-types.ts';
import { projectSessionQueue } from './server/queue-projection.ts';

export interface ReconcileDispatchingDeps {
  store: SessionQueueStore;
  readAuthoritativeOperation(sessionId: string, requestId: string): Promise<Operation | undefined>;
  isAttemptActiveInProcess?(row: StoredQueuedMessageRow): boolean;
  isStopped(): boolean;
  notifyQueueChanged(sessionId: string): Promise<void>;
  syncActiveSession(sessionId: string, options: { scheduleAfter: boolean }): Promise<void>;
  log: {
    warn(fields: Record<string, unknown>, msg: string): void;
  };
}

/**
 * Reconcile persisted `dispatching` queue rows against their authoritative
 * operation outcome. Never requeues an `unknown` operation (prevents double-send)
 * and never reclaims rows whose attempt is still actively owned by this process.
 */
export async function reconcileDispatchingRows(
  deps: ReconcileDispatchingDeps,
  rows: StoredQueuedMessageRow[],
  options: {
    scheduleAfter: boolean;
    respectClaimLease?: boolean;
    /** When true (speculative drain tick), skip probing rows whose claim lease has not yet expired. */
    deferWithinClaimLease?: boolean;
  },
): Promise<void> {
  if (!rows.length) return;
  const touchedSessions = new Set<string>();
  const nowMs = Date.now();
  for (const row of rows) {
    if (deps.isStopped()) return;
    if (deps.isAttemptActiveInProcess?.(row)) continue;
    const withinClaimLease =
      typeof row.payload.claimLeaseUntil === 'number' && row.payload.claimLeaseUntil > nowMs;
    if (options.deferWithinClaimLease && withinClaimLease) continue;
    const opId = effectiveQueueOperationId(row);
    const guard = {
      attemptOperationId: opId,
      attemptVersion: row.payload.attemptVersion,
    };
    try {
      const op = await deps.readAuthoritativeOperation(row.sessionId, opId);
      let settled = false;
      if (!op) {
        if (options.respectClaimLease && withinClaimLease) {
          continue;
        }
        settled = await deps.store.requeue(row.id, guard);
      } else if (op.state === 'completed') {
        settled = await deps.store.markDelivered(row.id, op.receipt, guard);
      } else if (op.state === 'unknown') {
        settled = await deps.store.markFailed(
          row.id,
          op.error?.code ?? 'delivery_unknown',
          op.error?.message ?? '重启恢复时发现该投递状态未确认，为防重复已停止自动重发。',
          guard,
        );
      } else if (op.state === 'failed') {
        settled = await deps.store.markFailed(
          row.id,
          op.error?.code ?? 'send_failed',
          op.error?.message ?? '排队消息投递失败。',
          guard,
        );
      }
      if (settled) touchedSessions.add(row.sessionId);
    } catch (error) {
      deps.log.warn(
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
  for (const sid of touchedSessions) {
    await deps.notifyQueueChanged(sid);
    await deps.syncActiveSession(sid, options);
  }
}

export async function applyReconciledOperationToQueue(
  deps: Pick<
    ReconcileDispatchingDeps,
    'store' | 'isStopped' | 'notifyQueueChanged' | 'syncActiveSession'
  >,
  event: ReconciledOperationEvent,
): Promise<void> {
  if (deps.isStopped() || event.kind !== 'message') return;
  let row = await deps.store.findByRequestId(event.requestId);
  if (!row) {
    const dispatching = await deps.store.listDispatching();
    row = dispatching.find((item) => effectiveQueueOperationId(item) === event.requestId);
  }
  if (!row && event.outcome.state === 'completed') {
    row = await deps.store.findFailedUnknownByOperationId?.(event.requestId);
  }
  if (row) {
    const guard = {
      attemptOperationId: event.requestId,
      attemptVersion: row.payload.attemptVersion,
    };
    let updated = false;
    if (
      event.outcome.state === 'completed' &&
      (row.status === 'dispatching' ||
        (row.status === 'failed' && row.errorCode === 'delivery_unknown'))
    ) {
      updated = await deps.store.markDelivered(row.id, event.outcome.receipt, guard, {
        allowUpgradeFromUnknownFailed: true,
      });
    } else if (row.status === 'dispatching' && event.outcome.state !== 'completed') {
      updated = await deps.store.markFailed(
        row.id,
        event.outcome.error.code,
        event.outcome.error.message,
        guard,
      );
    }
    if (updated) {
      await deps.notifyQueueChanged(row.sessionId);
    }
  }
  const targetSessionId = row?.sessionId ?? event.sessionId;
  await deps.syncActiveSession(targetSessionId, { scheduleAfter: true });
}

export async function resolveQueueSessionScope(
  deps: {
    events: EventStorage;
    hub?: DeviceHub;
    directory: SessionDirectory;
    service: PierService;
  },
  sessionId: string,
): Promise<EventSessionScope | undefined> {
  const tracked = await deps.events.trackedScope(sessionId);
  if (tracked) return tracked;
  const remote = parseRemote(sessionId);
  if (remote && deps.hub) {
    const found = (await deps.hub.store.get(remote.device))?.sessions.find(
      (s) => s.id === remote.session,
    );
    if (found) return { id: sessionId, agent: found.agent, cwd: found.cwd };
  }
  try {
    const list = await deps.directory.read();
    const found = list.sessions.find((s) => s.id === sessionId);
    if (found) return { id: sessionId, agent: found.agent, cwd: found.cwd };
  } catch {
    // Ignore directory read errors during best-effort capability notification.
  }
  if (!remote) {
    try {
      return await deps.service.resolveObservedScope(sessionId);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export async function notifySessionQueueChanged(
  deps: {
    store?: SessionQueueStore;
    events: EventStorage;
    eventBus: import('./storage/event-bus.ts').HubEventBus;
    hub?: DeviceHub;
    directory: SessionDirectory;
    service: PierService;
    log: { warn(fields: Record<string, unknown>, msg: string): void };
  },
  sessionId: string,
  nativeItems?: readonly import('@ai-pier/core').QueuedMessage[],
): Promise<void> {
  try {
    const daemonItems = deps.store
      ? (await deps.store.listActive(sessionId)).map(toQueuedMessage)
      : [];
    const queuedCount = projectSessionQueue({ sessionId, nativeItems, daemonItems }).totalCount;
    await deps.events.notifyDirectoryChange();
    void deps.eventBus
      .publish({ type: 'session.queue.changed', sessionId, queuedCount })
      .catch(() => {});
    if (deps.events.notifySessionCapabilities) {
      const scope = await resolveQueueSessionScope(deps, sessionId);
      if (scope) await deps.events.notifySessionCapabilities(scope);
    }
  } catch (error) {
    deps.log.warn(
      { sessionId, code: error instanceof PierError ? error.code : 'queue_notify_failed' },
      'pier.queue.notify_failed',
    );
  }
}

export async function probeSessionReadyForDrain(
  deps: {
    journal: JournalStorage;
    service: PierService;
    store?: SessionQueueStore;
    resolveQueuedTarget?: QueuedDispatchDeps['resolveQueuedTarget'];
  },
  sessionId: string,
): Promise<{ ready: boolean; detail?: Detail }> {
  // The original session owns FIFO order, while the current recipient owns readiness.
  if (deps.store && deps.resolveQueuedTarget) {
    const [head] = await deps.store.listActive(sessionId, true);
    if (!head || head.status !== 'queued') return { ready: false };
    if (head.payload.logicalTarget) {
      try {
        sessionId = (await deps.resolveQueuedTarget(head)).resolvedSessionId;
      } catch (error) {
        // Dispatch records permanent resolution / authorization failures against the claimed row.
        if (error instanceof PierError && error.status < 500) return { ready: true };
        throw error;
      }
    }
  }
  if (await deps.journal.hasActiveSend?.(sessionId)) return { ready: false };
  try {
    const detail = await deps.service.read(sessionId, {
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
