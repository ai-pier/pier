import {
  GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
  brokerAttachmentIsStale,
  type BrokerAttachment,
  type BrokerBindingMutation,
  type BrokerCall,
  type BrokerCallResult,
  type BrokerEventEnvelope,
  type BrokerNotification,
  type BrokerOperationRecord,
} from './runtime-broker-protocol.ts';
import { PierError } from '@ai-pier/core';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';

export function isDurableBrokerEvent(event: BrokerEventEnvelope): boolean {
  if (event.type === 'stream_update') return event.update.type !== 'delta';
  return Boolean(
    event.change.transition || event.change.changedTurn || event.change.historyRewritten,
  );
}

/**
 * Tracks cumulative broker event ACKs within an epoch.
 *
 * ACKs only advance across a contiguous prefix of persisted events. If any
 * durable event fails persistence or arrives with a `durableSeq` gap, the epoch
 * is frozen so no subsequent frame can advance `broker.ack` or the replay cursor
 * past the missing/failed durable frame.
 */
export class BrokerEventAckTracker {
  private _epoch = '';
  private _ackedSeq = 0;
  private _lastDurableSeq: number | undefined;
  private _frozen = false;

  get epoch(): string {
    return this._epoch;
  }

  get ackedSeq(): number {
    return this._ackedSeq;
  }

  get isFrozen(): boolean {
    return this._frozen;
  }

  reset(epoch: string, cursor: number): void {
    this._epoch = epoch;
    this._ackedSeq = Math.max(0, cursor);
    this._lastDurableSeq = undefined;
    this._frozen = false;
  }

  checkDurableGap(event: BrokerEventEnvelope): boolean {
    if (event.epoch !== this._epoch || this._frozen) return this._frozen;
    if (isDurableBrokerEvent(event) && typeof event.durableSeq === 'number') {
      if (this._lastDurableSeq !== undefined && event.durableSeq > this._lastDurableSeq + 1) {
        this._frozen = true;
        return true;
      }
    }
    return false;
  }

  recordSuccess(event: BrokerEventEnvelope): number | undefined {
    if (event.epoch !== this._epoch || this._frozen) return undefined;
    if (isDurableBrokerEvent(event) && typeof event.durableSeq === 'number') {
      if (this._lastDurableSeq !== undefined && event.durableSeq > this._lastDurableSeq + 1) {
        this._frozen = true;
        return undefined;
      }
      if (this._lastDurableSeq === undefined || event.durableSeq > this._lastDurableSeq) {
        this._lastDurableSeq = event.durableSeq;
      }
    }
    if (event.seq > this._ackedSeq) {
      this._ackedSeq = event.seq;
    }
    return this._ackedSeq;
  }

  recordFailure(event: BrokerEventEnvelope): void {
    if (event.epoch !== this._epoch) return;
    if (isDurableBrokerEvent(event)) {
      this._frozen = true;
    }
  }
}

/**
 * Replay buffered broker events during attach/reconnect while enforcing contiguous
 * durable ACK semantics: if any durable frame fails persistence or exhibits a
 * `durableSeq` gap, subsequent frames in the same epoch are not applied or ACKed.
 */
export async function replayBrokerSnapshotEvents(
  tracker: BrokerEventAckTracker,
  events: readonly BrokerEventEnvelope[],
  applyEvent: (event: BrokerEventEnvelope) => Promise<void>,
): Promise<void> {
  for (const event of events) {
    if (tracker.isFrozen || tracker.checkDurableGap(event)) break;
    try {
      await applyEvent(event);
      tracker.recordSuccess(event);
    } catch (error) {
      tracker.recordFailure(event);
      console.error(
        `[ai-pier] broker replay event failed (seq=${event.seq}):`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

export interface BrokerNotificationDispatchContext {
  epoch: string;
  ackTracker: BrokerEventAckTracker;
  isLocalOperation(requestId: string): boolean;
  applyBinding(mutation: BrokerBindingMutation): Promise<void>;
  applyEvent(event: BrokerEventEnvelope): Promise<void>;
  reconcileOperation(operation: BrokerOperationRecord): Promise<void>;
  acknowledgeOperation(requestId: string): void;
  releaseTransient(requestId: string, claimToken?: string): Promise<void>;
  syncCapabilities(
    agent: string,
    capabilities: Extract<BrokerNotification, { method: 'broker.capabilities' }>['capabilities'],
  ): void;
  sendAck(ack: { epoch: string; seq?: number; bindingSeq?: number }): void;
}

export async function dispatchBrokerNotification(
  message: BrokerNotification,
  ctx: BrokerNotificationDispatchContext,
): Promise<void> {
  switch (message.method) {
    case 'broker.binding':
      await ctx.applyBinding(message.mutation);
      ctx.sendAck({ epoch: ctx.epoch, bindingSeq: message.mutation.seq });
      break;
    case 'broker.event': {
      if (ctx.ackTracker.isFrozen || ctx.ackTracker.checkDurableGap(message.event)) break;
      try {
        await ctx.applyEvent(message.event);
        const ackSeq = ctx.ackTracker.recordSuccess(message.event);
        if (ackSeq !== undefined) {
          ctx.sendAck({ epoch: ctx.epoch, seq: ackSeq });
        }
      } catch (eventError) {
        ctx.ackTracker.recordFailure(message.event);
        throw eventError;
      }
      break;
    }
    case 'broker.operation':
      if (ctx.isLocalOperation(message.operation.requestId)) break;
      await ctx.reconcileOperation(message.operation);
      ctx.acknowledgeOperation(message.operation.requestId);
      break;
    case 'broker.operation_released':
      if (ctx.isLocalOperation(message.requestId)) break;
      await ctx.releaseTransient(message.requestId, message.claimToken);
      break;
    case 'broker.capabilities':
      ctx.syncCapabilities(message.agent, message.capabilities);
      break;
  }
}

export async function applyBrokerAttachmentState(params: {
  snapshot: BrokerAttachment;
  journal: JournalStorage;
  events: EventStorage;
  ackTracker: BrokerEventAckTracker;
  chunkAssembler?: { discardUpTo(seq: number): void };
  setCursor(cursor: number): void;
  isOperationActive(id: string): boolean;
  reconcile(operation: BrokerOperationRecord): Promise<void>;
  releaseTransient(requestId: string, claimToken?: string): Promise<void>;
  applyEvent(event: BrokerEventEnvelope): Promise<void>;
  sendAttachAck(ack: {
    epoch: string;
    seq: number;
    bindingSeq?: number;
    operations: string[];
  }): Promise<void>;
}): Promise<number> {
  const { snapshot, journal, events, ackTracker } = params;
  journal.setActiveOperationProbe?.((id) => params.isOperationActive(id));
  for (const mutation of snapshot.bindingMutations) await journal.applyRuntimeBinding(mutation);
  for (const operation of snapshot.activeOperations) await params.reconcile(operation);
  for (const operation of snapshot.settledOperations) await params.reconcile(operation);
  for (const released of snapshot.releasedOperations ?? []) {
    await params.releaseTransient(released.requestId, released.claimToken);
  }
  const cursor = await events.brokerCursor(snapshot.epoch);
  // Reset client cursor BEFORE replaying snapshot events so switching to a new
  // broker epoch (e.g. A:8 -> B:1,2) never skips B1/B2 against stale cursor 8.
  params.setCursor(cursor);
  ackTracker.reset(snapshot.epoch, cursor);
  params.chunkAssembler?.discardUpTo(ackTracker.ackedSeq);
  await replayBrokerSnapshotEvents(ackTracker, snapshot.replayEvents, params.applyEvent);
  params.chunkAssembler?.discardUpTo(ackTracker.ackedSeq);
  await params.sendAttachAck({
    epoch: snapshot.epoch,
    seq: ackTracker.ackedSeq,
    bindingSeq: snapshot.bindingMutations.at(-1)?.seq,
    operations: snapshot.settledOperations.map((operation) => operation.requestId),
  });
  return ackTracker.ackedSeq;
}

export async function decideBrokerReplacement(params: {
  snapshot: BrokerAttachment;
  hostVersion: string;
  allowInitialShutdown: boolean;
  activeCount: number;
  clearReplacement(): void;
  markStale(): void;
  noteDeferred(reason: 'active_operations'): void;
  notifyBusy(): void;
  requestShutdown(timeoutMs: number): Promise<unknown>;
}): Promise<boolean> {
  if (!brokerAttachmentIsStale(params.snapshot, params.hostVersion)) {
    params.clearReplacement();
    return true;
  }
  params.markStale();
  if (!params.allowInitialShutdown || params.activeCount > 0) {
    if (params.activeCount > 0) params.noteDeferred('active_operations');
    else params.notifyBusy();
    return true;
  }
  try {
    await params.requestShutdown(GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS);
    return false;
  } catch (error) {
    if (!(error instanceof PierError && error.code === 'runtime_busy')) throw error;
    params.notifyBusy();
    return true;
  }
}

export async function dispatchBrokerCallWithCancel(params: {
  wireCall: BrokerCall;
  signal?: AbortSignal;
  useRemoteCancel: boolean;
  cancelId?: string;
  sendCancel(cancelId: string): void;
  sendCall(call: BrokerCall, signal?: AbortSignal): Promise<BrokerCallResult>;
}): Promise<BrokerCallResult> {
  const { wireCall, signal, useRemoteCancel, cancelId, sendCancel, sendCall } = params;
  if (!signal) return sendCall(wireCall);
  const onAbort = () => {
    if (useRemoteCancel && cancelId) sendCancel(cancelId);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await sendCall(wireCall, signal);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function connectRuntimeBrokerWithRetry<
  TClient extends {
    attach(allowInitialShutdown: boolean): Promise<boolean>;
    detachForShutdown(): Promise<void>;
  },
>(params: {
  maxAttempts: number;
  openExisting(): Promise<import('node:net').Socket | undefined>;
  relaunch(): Promise<import('node:net').Socket>;
  createClient(socket: import('node:net').Socket): TClient;
}): Promise<TClient> {
  let socket = await params.openExisting();
  for (let attempt = 1; attempt <= params.maxAttempts; attempt += 1) {
    socket ??= await params.relaunch();
    const client = params.createClient(socket);
    try {
      if (await client.attach(attempt < params.maxAttempts)) return client;
    } catch (error) {
      await client.detachForShutdown();
      throw error;
    }
    await client.detachForShutdown();
    socket = undefined;
  }
  throw new PierError('runtime_unavailable', '运行时托管进程连接重试超过上限。', 503);
}

export function syncBrokerReplacementState(params: {
  snapshot: BrokerAttachment;
  hostVersion: string;
  activeCount: number;
  clear(): void;
  markStale(): void;
  notifyBusy(): void;
}): void {
  if (!brokerAttachmentIsStale(params.snapshot, params.hostVersion)) {
    params.clear();
    return;
  }
  params.markStale();
  if (params.activeCount === 0) params.notifyBusy();
}

export function buildBrokerAttachRequest(
  host: import('./runtime-broker-protocol.ts').BrokerHost,
  hostVersion: string,
) {
  return {
    method: 'broker.attach' as const,
    version: 1 as const,
    host,
    hostVersion,
    supportsOperationReleased: true,
  };
}

export function clearBrokerTransientIssues(events: {
  clearTransientRestartIssues?: () => unknown;
}): void {
  const clear = events.clearTransientRestartIssues;
  if (typeof clear === 'function') void Promise.resolve(clear.call(events)).catch(() => undefined);
}

export function fanoutBrokerReconnected(
  events: {
    clearTransientRestartIssues?: () => unknown;
    requestCatalog?: () => unknown;
  },
  listeners: Iterable<() => void>,
): void {
  clearBrokerTransientIssues(events);
  const req = events.requestCatalog;
  if (typeof req === 'function') void Promise.resolve(req.call(events)).catch(() => undefined);
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      console.warn(
        '[ai-pier] broker reconnect listener failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
