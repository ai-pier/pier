import { PierError, type Operation } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { parseRemote, type DeviceHub } from './device-hub.ts';
import type { SessionDirectory } from './session-directory.ts';
import type { EventSessionScope, EventStorage } from './storage/event-types.ts';
import type { ReconciledOperationEvent } from './storage/types.ts';
import {
  effectiveQueueOperationId,
  type SessionQueueStore,
  type StoredQueuedMessageRow,
} from './session-queue-types.ts';

export interface ReconcileDispatchingDeps {
  store: SessionQueueStore;
  readAuthoritativeOperation(sessionId: string, requestId: string): Promise<Operation | undefined>;
  isStopped(): boolean;
  notifyQueueChanged(sessionId: string): Promise<void>;
  syncActiveSession(sessionId: string, options: { scheduleAfter: boolean }): Promise<void>;
  log: {
    warn(fields: Record<string, unknown>, msg: string): void;
  };
}

/**
 * Reconcile persisted `dispatching` queue rows against their authoritative
 * operation outcome. Never requeues an `unknown` operation (prevents double-send).
 */
export async function reconcileDispatchingRows(
  deps: ReconcileDispatchingDeps,
  rows: StoredQueuedMessageRow[],
  options: { scheduleAfter: boolean },
): Promise<void> {
  if (!rows.length) return;
  const touchedSessions = new Set<string>();
  for (const row of rows) {
    if (deps.isStopped()) return;
    const opId = effectiveQueueOperationId(row);
    try {
      const op = await deps.readAuthoritativeOperation(row.sessionId, opId);
      let settled = false;
      if (!op) {
        settled = await deps.store.requeue(row.id);
      } else if (op.state === 'completed') {
        settled = await deps.store.markDelivered(row.id, op.receipt);
      } else if (op.state === 'unknown') {
        settled = await deps.store.markFailed(
          row.id,
          op.error?.code ?? 'delivery_unknown',
          op.error?.message ?? '重启恢复时发现该投递状态未确认，为防重复已停止自动重发。',
        );
      } else if (op.state === 'failed') {
        settled = await deps.store.markFailed(
          row.id,
          op.error?.code ?? 'send_failed',
          op.error?.message ?? '排队消息投递失败。',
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
  if (row && row.status === 'dispatching') {
    if (event.outcome.state === 'completed') {
      await deps.store.markDelivered(row.id, event.outcome.receipt);
    } else {
      await deps.store.markFailed(row.id, event.outcome.error.code, event.outcome.error.message);
    }
    await deps.notifyQueueChanged(row.sessionId);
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
