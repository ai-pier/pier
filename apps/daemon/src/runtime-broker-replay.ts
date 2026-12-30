import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import {
  BROKER_ATTACH_TIMEOUT_MS,
  BROKER_CONTROL_TIMEOUT_MS,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerBindingMutation,
  type BrokerEventEnvelope,
  type BrokerHost,
  type BrokerNotification,
  type BrokerOperationRecord,
  type BrokerReplayChunk,
  type BrokerReplayPageResult,
  type BrokerRuntimeFailure,
} from './runtime-broker-protocol.ts';
import {
  applyBrokerAttachmentState,
  buildBrokerAttachRequest,
  replayBrokerSnapshotEvents,
  type BrokerEventAckTracker,
} from './runtime-broker-ack.ts';
import {
  BrokerChunkAssembler,
  sliceAllBrokerEventChunks,
  type BrokerEventBuffer,
} from './runtime-broker-event-buffer.ts';
export { BrokerChunkAssembler } from './runtime-broker-event-buffer.ts';
import {
  encodeBrokerWireFrame,
  measureBrokerResponseFrameBytes,
  type BrokerPeer,
} from './runtime-broker-peer.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';

const ATTACH_REPLAY_META_HEADROOM_BYTES = 256;

export function buildPaginatedBrokerAttachRequest(host: BrokerHost, hostVersion: string) {
  return { ...buildBrokerAttachRequest(host, hostVersion), supportsPaginatedReplay: true };
}

export function resolveBrokerNotification(
  message: BrokerNotification,
  assembler: BrokerChunkAssembler,
): BrokerNotification | undefined {
  if (message.method !== 'broker.event_chunk') return message;
  const assembled = assembler.push(message.chunk);
  return assembled ? { method: 'broker.event', event: assembled } : undefined;
}

type ReleasedOperationRef = { requestId: string; claimToken?: string };
type ReplayPageRequester = (
  request: { epoch: string; afterSeq: number; chunkIndex?: number; stateCursor?: string },
  timeoutMs: number,
) => Promise<BrokerReplayPageResult>;
type BrokerAckPayload = {
  epoch: string;
  seq?: number;
  bindingSeq?: number;
  operations?: string[];
};

/** Server-side deferred attach state when `bindings`/`operations`/`mutations` overflow one frame. */
export interface PendingAttachState {
  cursor: string;
  bindings: BrokerBinding[];
  bindingMutations: BrokerBindingMutation[];
  activeOperations: BrokerOperationRecord[];
  settledOperations: BrokerOperationRecord[];
  releasedOperations: ReleasedOperationRef[];
}

function hasPendingState(state: PendingAttachState): boolean {
  return (
    state.bindings.length > 0 ||
    state.bindingMutations.length > 0 ||
    state.activeOperations.length > 0 ||
    state.settledOperations.length > 0 ||
    state.releasedOperations.length > 0
  );
}

function takeSlice<T>(source: T[], remaining: number): { taken: T[]; used: number } {
  const taken: T[] = [];
  let used = 0;
  while (source.length > 0) {
    const itemBytes = encodeBrokerWireFrame(source[0]).bytes + 1;
    if (used + itemBytes > remaining) break;
    taken.push(source.shift()!);
    used += itemBytes;
  }
  return { taken, used };
}

function takeStateSlice(queue: PendingAttachState, budget: number) {
  let rem = Math.max(0, budget);
  const bindings = takeSlice(queue.bindings, rem);
  rem -= bindings.used;
  const bindingMutations = takeSlice(queue.bindingMutations, rem);
  rem -= bindingMutations.used;
  const activeOperations = takeSlice(queue.activeOperations, rem);
  rem -= activeOperations.used;
  const settledOperations = takeSlice(queue.settledOperations, rem);
  rem -= settledOperations.used;
  const releasedOperations = takeSlice(queue.releasedOperations, rem);
  return {
    bindings: bindings.taken,
    bindingMutations: bindingMutations.taken,
    activeOperations: activeOperations.taken,
    settledOperations: settledOperations.taken,
    releasedOperations: releasedOperations.taken,
    count:
      bindings.taken.length +
      bindingMutations.taken.length +
      activeOperations.taken.length +
      settledOperations.taken.length +
      releasedOperations.taken.length,
  };
}

function safeChunkBudget(maxFrameBytes: number, replayBatchBytes: number): number {
  return Math.max(512, Math.min(replayBatchBytes, maxFrameBytes - 512));
}

export type BoundedAttachOutcome =
  | {
      ok: true;
      attachment: BrokerAttachment;
      replayInProgress: boolean;
      pendingState?: PendingAttachState;
    }
  | { ok: false; error: PierError };

/**
 * Construct a `broker.attach` response strictly bounded by `maxFrameBytes` in actual wire bytes.
 * Legacy clients (`supportsPaginatedReplay !== true`) either receive the full single-frame
 * snapshot (`replayInProgress = false`) or are explicitly rejected with `broker_version` (409).
 */
export function buildBoundedBrokerAttach(params: {
  epoch: string;
  brokerVersion: string;
  bindings: BrokerBinding[];
  runtimeFailures: BrokerRuntimeFailure[];
  bindingMutations: BrokerBindingMutation[];
  activeOperations: BrokerOperationRecord[];
  settledOperations: BrokerOperationRecord[];
  releasedOperations: Array<{ requestId: string; claimToken?: string }>;
  events: BrokerEventBuffer;
  supportsPaginatedReplay: boolean;
  maxFrameBytes: number;
  replayBatchBytes: number;
  pendingUpgrade: boolean;
  reloadRecommended: boolean;
}): BoundedAttachOutcome {
  const { epoch, brokerVersion, bindings, runtimeFailures, bindingMutations, activeOperations } =
    params;
  const { settledOperations, releasedOperations, events, supportsPaginatedReplay } = params;
  const { maxFrameBytes, replayBatchBytes, pendingUpgrade, reloadRecommended } = params;
  const baseMeta = {
    epoch,
    brokerVersion,
    capabilities: { cancelCall: true, paginatedReplay: true, chunkedReplay: true },
    ...(runtimeFailures.length ? { runtimeFailures } : {}),
    pendingUpgrade,
    reloadRecommended,
  };

  if (!supportsPaginatedReplay) {
    const fullSnapshot: BrokerAttachment = {
      ...baseMeta,
      bindings,
      bindingMutations,
      activeOperations,
      settledOperations,
      ...(releasedOperations.length ? { releasedOperations } : {}),
      replayEvents: events.replay(),
    };
    if (measureBrokerResponseFrameBytes(fullSnapshot) > maxFrameBytes) {
      return {
        ok: false,
        error: new PierError(
          'broker_version',
          '当前积压回放超出旧客户端单帧上限，请升级客户端以支持分页回放后再连接。',
          409,
        ),
      };
    }
    return { ok: true, attachment: fullSnapshot, replayInProgress: false };
  }

  const chunkMaxBytes = safeChunkBudget(maxFrameBytes, replayBatchBytes);
  const fullStateBase: BrokerAttachment = {
    ...baseMeta,
    bindings,
    bindingMutations,
    activeOperations,
    settledOperations,
    ...(releasedOperations.length ? { releasedOperations } : {}),
    replayEvents: [],
  };
  const baseBytes = measureBrokerResponseFrameBytes(fullStateBase);

  if (baseBytes + ATTACH_REPLAY_META_HEADROOM_BYTES <= maxFrameBytes) {
    const eventBudget = Math.min(
      replayBatchBytes,
      maxFrameBytes - baseBytes - ATTACH_REPLAY_META_HEADROOM_BYTES,
    );
    if (eventBudget >= 512) {
      const firstPage = events.replayPage({ afterSeq: 0, maxBytes: eventBudget, chunkMaxBytes });
      const candidate: BrokerAttachment = {
        ...fullStateBase,
        replayEvents: [...firstPage.events],
        ...(firstPage.replayChunk ? { replayChunk: firstPage.replayChunk } : {}),
        ...(firstPage.hasMore
          ? {
              replayHasMore: true,
              ...(firstPage.nextAfterSeq !== undefined
                ? { replayNextAfterSeq: firstPage.nextAfterSeq }
                : {}),
              ...(firstPage.nextChunkIndex !== undefined
                ? { replayNextChunkIndex: firstPage.nextChunkIndex }
                : {}),
            }
          : {}),
      };
      while (
        candidate.replayEvents.length > 1 &&
        measureBrokerResponseFrameBytes(candidate) > maxFrameBytes
      ) {
        candidate.replayEvents.pop();
        candidate.replayHasMore = true;
        candidate.replayNextAfterSeq = candidate.replayEvents.at(-1)!.seq;
      }
      if (measureBrokerResponseFrameBytes(candidate) <= maxFrameBytes) {
        return {
          ok: true,
          attachment: candidate,
          replayInProgress: Boolean(candidate.replayHasMore),
        };
      }
    }
    const hasEvents = events.hasEventsAfter(0);
    return {
      ok: true,
      attachment: {
        ...fullStateBase,
        ...(hasEvents ? { replayHasMore: true, replayNextAfterSeq: 0 } : {}),
      },
      replayInProgress: hasEvents,
    };
  }

  const queue: PendingAttachState = {
    cursor: randomUUID(),
    bindings: [...bindings],
    bindingMutations: [...bindingMutations],
    activeOperations: [...activeOperations],
    settledOperations: [...settledOperations],
    releasedOperations: [...releasedOperations],
  };
  const emptyShell: BrokerAttachment = {
    ...baseMeta,
    bindings: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    replayEvents: [],
    replayHasMore: true,
    replayNextAfterSeq: 0,
    stateCursor: queue.cursor,
  };
  const slice = takeStateSlice(
    queue,
    maxFrameBytes - measureBrokerResponseFrameBytes(emptyShell) - 128,
  );
  const hasMoreEvents = events.hasEventsAfter(0);
  const hasMoreState = hasPendingState(queue);
  const attachment: BrokerAttachment = {
    ...baseMeta,
    bindings: slice.bindings,
    bindingMutations: slice.bindingMutations,
    activeOperations: slice.activeOperations,
    settledOperations: slice.settledOperations,
    ...(slice.releasedOperations.length ? { releasedOperations: slice.releasedOperations } : {}),
    replayEvents: [],
    ...(hasMoreState ? { stateCursor: queue.cursor } : {}),
    ...(hasMoreState || hasMoreEvents ? { replayHasMore: true, replayNextAfterSeq: 0 } : {}),
  };
  if (measureBrokerResponseFrameBytes(attachment) > maxFrameBytes) {
    queue.releasedOperations.unshift(...(attachment.releasedOperations ?? []));
    queue.settledOperations.unshift(...attachment.settledOperations);
    queue.activeOperations.unshift(...attachment.activeOperations);
    queue.bindingMutations.unshift(...attachment.bindingMutations);
    queue.bindings.unshift(...attachment.bindings);
    Object.assign(attachment, {
      bindings: [],
      bindingMutations: [],
      activeOperations: [],
      settledOperations: [],
      stateCursor: queue.cursor,
      replayHasMore: true,
      replayNextAfterSeq: 0,
    });
    delete attachment.releasedOperations;
  }
  const stillPending = hasPendingState(queue);
  return {
    ok: true,
    attachment,
    replayInProgress: stillPending || hasMoreEvents,
    ...(stillPending ? { pendingState: queue } : {}),
  };
}

/** Serve one bounded `broker.replay` page (deferred `stateCursor` slice or event batch/chunk). */
export function buildBoundedBrokerReplayPage(params: {
  epoch: string;
  afterSeq: number;
  chunkIndex?: number;
  stateCursor?: string;
  requestedMaxBytes?: number;
  pendingState?: PendingAttachState;
  events: BrokerEventBuffer;
  maxFrameBytes: number;
  replayBatchBytes: number;
}): { result: BrokerReplayPageResult; pendingState?: PendingAttachState } {
  const { epoch, afterSeq, chunkIndex, stateCursor, requestedMaxBytes, pendingState, events } =
    params;
  const { maxFrameBytes, replayBatchBytes } = params;

  if (stateCursor) {
    if (!pendingState || pendingState.cursor !== stateCursor) {
      throw new PierError('invalid_request', '托管状态续传游标无效或已过期。', 409);
    }
    const shellBytes = measureBrokerResponseFrameBytes({
      epoch,
      events: [],
      nextStateCursor: stateCursor,
      hasMore: true,
      nextAfterSeq: afterSeq,
    });
    const slice = takeStateSlice(pendingState, maxFrameBytes - shellBytes - 128);
    if (slice.count === 0 && hasPendingState(pendingState)) {
      throw new PierError('ipc_frame_too_large', '单条托管状态记录超过 IPC 单帧上限。', 413);
    }
    const moreState = hasPendingState(pendingState);
    const moreEvents = !moreState && events.hasEventsAfter(afterSeq);
    const result: BrokerReplayPageResult = {
      epoch,
      events: [],
      ...(slice.bindings.length ? { bindings: slice.bindings } : {}),
      ...(slice.bindingMutations.length ? { bindingMutations: slice.bindingMutations } : {}),
      ...(slice.activeOperations.length ? { activeOperations: slice.activeOperations } : {}),
      ...(slice.settledOperations.length ? { settledOperations: slice.settledOperations } : {}),
      ...(slice.releasedOperations.length ? { releasedOperations: slice.releasedOperations } : {}),
      ...(moreState ? { nextStateCursor: stateCursor } : {}),
      hasMore: moreState || moreEvents,
      ...(moreState || moreEvents ? { nextAfterSeq: afterSeq } : {}),
    };
    return { result, ...(moreState ? { pendingState } : {}) };
  }

  const chunkMaxBytes = safeChunkBudget(maxFrameBytes, replayBatchBytes);
  const batchLimit =
    typeof requestedMaxBytes === 'number' &&
    Number.isFinite(requestedMaxBytes) &&
    requestedMaxBytes > 0
      ? Math.min(Math.trunc(requestedMaxBytes), chunkMaxBytes)
      : chunkMaxBytes;
  let page = events.replayPage({ afterSeq, maxBytes: batchLimit, chunkIndex, chunkMaxBytes });
  let result: BrokerReplayPageResult = {
    epoch,
    events: [...page.events],
    ...(page.replayChunk ? { replayChunk: page.replayChunk } : {}),
    hasMore: page.hasMore,
    ...(page.nextAfterSeq !== undefined ? { nextAfterSeq: page.nextAfterSeq } : {}),
    ...(page.nextChunkIndex !== undefined ? { nextChunkIndex: page.nextChunkIndex } : {}),
  };
  while (result.events.length > 1 && measureBrokerResponseFrameBytes(result) > maxFrameBytes) {
    result.events.pop();
    result.hasMore = true;
    result.nextAfterSeq = result.events.at(-1)!.seq;
  }
  if (result.events.length === 1 && measureBrokerResponseFrameBytes(result) > maxFrameBytes) {
    page = events.replayPage({
      afterSeq: result.events[0]!.seq - 1,
      maxBytes: 256,
      chunkIndex: 0,
      chunkMaxBytes,
    });
    result = {
      epoch,
      events: [],
      ...(page.replayChunk ? { replayChunk: page.replayChunk } : {}),
      hasMore: page.hasMore,
      ...(page.nextAfterSeq !== undefined ? { nextAfterSeq: page.nextAfterSeq } : {}),
      ...(page.nextChunkIndex !== undefined ? { nextChunkIndex: page.nextChunkIndex } : {}),
    };
  }
  return { result, pendingState };
}

/** Send a live broker event, chunking oversized durable frames or disconnecting legacy peers. */
export function sendBrokerLiveEvent(params: {
  client: BrokerPeer;
  event: BrokerEventEnvelope;
  durable: boolean;
  supportsChunked: boolean;
  maxFrameBytes: number;
  chunkMaxBytes: number;
}): void {
  const { client, event, durable, supportsChunked, maxFrameBytes, chunkMaxBytes } = params;
  const frame = { method: 'broker.event' as const, event };
  if (encodeBrokerWireFrame(frame).bytes <= maxFrameBytes) {
    client.send(frame);
    return;
  }
  if (!durable) return;
  if (!supportsChunked) {
    client.disconnect(
      new PierError(
        'broker_version',
        '单条持久化事件超出旧客户端单帧上限，请升级客户端以支持分片传输。',
        409,
      ),
    );
    return;
  }
  for (const chunk of sliceAllBrokerEventChunks(
    event,
    safeChunkBudget(maxFrameBytes, chunkMaxBytes),
  )) {
    client.send({ method: 'broker.event_chunk', chunk });
  }
}

export async function drainBrokerReplayPages(params: {
  snapshot: BrokerAttachment;
  ackTracker: BrokerEventAckTracker;
  chunkAssembler: BrokerChunkAssembler;
  journal?: JournalStorage;
  isDetaching: () => boolean;
  reconcile?: (operation: BrokerOperationRecord) => Promise<void>;
  releaseTransient?: (requestId: string, claimToken?: string) => Promise<void>;
  onMoreBindings?: (bindings: BrokerBinding[]) => void;
  requestReplayPage: ReplayPageRequester;
  applyEvent: (event: BrokerEventEnvelope) => Promise<void>;
  sendAck: (ack: BrokerAckPayload, timeoutMs: number) => Promise<unknown>;
}): Promise<number> {
  const { snapshot, ackTracker, chunkAssembler, journal, isDetaching } = params;
  const { reconcile, releaseTransient, onMoreBindings, requestReplayPage, applyEvent, sendAck } =
    params;
  let lastAckedSeq = ackTracker.ackedSeq;
  const ackIfAdvanced = async () => {
    if (ackTracker.ackedSeq <= lastAckedSeq) return;
    await sendAck({ epoch: snapshot.epoch, seq: ackTracker.ackedSeq }, BROKER_CONTROL_TIMEOUT_MS);
    lastAckedSeq = ackTracker.ackedSeq;
  };
  const consumeChunk = async (chunk: BrokerReplayChunk) => {
    const assembled = chunkAssembler.push(chunk);
    if (!assembled) return;
    await replayBrokerSnapshotEvents(ackTracker, [assembled], applyEvent);
    await ackIfAdvanced();
  };
  if (snapshot.replayChunk) await consumeChunk(snapshot.replayChunk);

  let stateCursor = snapshot.stateCursor;
  let hasMore = Boolean(snapshot.replayHasMore || stateCursor);
  let nextAfterSeq =
    snapshot.replayNextAfterSeq ?? snapshot.replayEvents.at(-1)?.seq ?? ackTracker.ackedSeq;
  let nextChunkIndex = snapshot.replayNextChunkIndex ?? 0;

  while (stateCursor && !ackTracker.isFrozen && !isDetaching()) {
    const page = await requestReplayPage(
      { epoch: snapshot.epoch, afterSeq: nextAfterSeq, stateCursor },
      BROKER_ATTACH_TIMEOUT_MS,
    );
    if (page.epoch !== snapshot.epoch)
      throw new PierError('broker_epoch', '托管回放分片来自其他进程。', 409);
    if (page.bindings?.length) onMoreBindings?.(page.bindings);
    if (journal) for (const m of page.bindingMutations ?? []) await journal.applyRuntimeBinding(m);
    if (reconcile) {
      for (const op of page.activeOperations ?? []) await reconcile(op);
      for (const op of page.settledOperations ?? []) await reconcile(op);
    }
    if (releaseTransient) {
      for (const rel of page.releasedOperations ?? [])
        await releaseTransient(rel.requestId, rel.claimToken);
    }
    const ackBindingSeq = page.bindingMutations?.at(-1)?.seq;
    const ackOps = page.settledOperations?.map((op) => op.requestId) ?? [];
    if (ackBindingSeq !== undefined || ackOps.length > 0) {
      await sendAck(
        {
          epoch: snapshot.epoch,
          ...(ackBindingSeq !== undefined ? { bindingSeq: ackBindingSeq } : {}),
          ...(ackOps.length > 0 ? { operations: ackOps } : {}),
        },
        BROKER_CONTROL_TIMEOUT_MS,
      );
    }
    stateCursor = page.nextStateCursor;
    hasMore = page.hasMore;
    if (page.nextAfterSeq !== undefined) nextAfterSeq = page.nextAfterSeq;
    nextChunkIndex = page.nextChunkIndex ?? 0;
  }

  while (hasMore && !ackTracker.isFrozen && !isDetaching()) {
    const page = await requestReplayPage(
      {
        epoch: snapshot.epoch,
        afterSeq: nextAfterSeq,
        ...(nextChunkIndex > 0 ? { chunkIndex: nextChunkIndex } : {}),
      },
      BROKER_ATTACH_TIMEOUT_MS,
    );
    if (page.epoch !== snapshot.epoch)
      throw new PierError('broker_epoch', '托管回放分片来自其他进程。', 409);
    if (page.replayChunk) await consumeChunk(page.replayChunk);
    else if (page.events.length > 0) {
      await replayBrokerSnapshotEvents(ackTracker, page.events, applyEvent);
      await ackIfAdvanced();
    } else break;

    if (!page.hasMore) break;
    const candidateSeq = page.nextAfterSeq ?? page.events.at(-1)?.seq ?? page.replayChunk?.seq;
    const candidateChunk = page.nextChunkIndex ?? 0;
    if (candidateSeq === undefined) break;
    const progressed =
      candidateSeq > nextAfterSeq ||
      (candidateSeq === nextAfterSeq && candidateChunk > nextChunkIndex);
    if (!progressed) {
      throw new PierError('broker_replay_stalled', '托管回放分片游标未推进，已中止重放。', 502);
    }
    nextAfterSeq = candidateSeq;
    nextChunkIndex = candidateChunk;
    hasMore = page.hasMore;
  }
  return ackTracker.ackedSeq;
}

export async function applyBrokerAttachmentWithReplay(params: {
  snapshot: BrokerAttachment;
  journal: JournalStorage;
  events: EventStorage;
  ackTracker: BrokerEventAckTracker;
  chunkAssembler?: BrokerChunkAssembler;
  isDetaching: () => boolean;
  setCursor(cursor: number): void;
  isOperationActive(id: string): boolean;
  reconcile(operation: BrokerOperationRecord): Promise<void>;
  releaseTransient(requestId: string, claimToken?: string): Promise<void>;
  applyEvent(event: BrokerEventEnvelope): Promise<void>;
  onMoreBindings?(bindings: BrokerBinding[]): void;
  requestReplayPage: ReplayPageRequester;
  sendAttachAck(ack: BrokerAckPayload, timeoutMs?: number): Promise<void>;
}): Promise<number> {
  const chunkAssembler = params.chunkAssembler ?? new BrokerChunkAssembler();
  chunkAssembler.reset(params.snapshot.epoch);
  const initialSeq = await applyBrokerAttachmentState({
    snapshot: params.snapshot,
    journal: params.journal,
    events: params.events,
    ackTracker: params.ackTracker,
    setCursor: params.setCursor,
    isOperationActive: params.isOperationActive,
    reconcile: params.reconcile,
    releaseTransient: params.releaseTransient,
    applyEvent: params.applyEvent,
    sendAttachAck: (ack) => params.sendAttachAck(ack, BROKER_CONTROL_TIMEOUT_MS),
  });
  if (
    !params.snapshot.replayHasMore &&
    !params.snapshot.replayChunk &&
    !params.snapshot.stateCursor
  ) {
    return initialSeq;
  }
  return drainBrokerReplayPages({
    snapshot: params.snapshot,
    ackTracker: params.ackTracker,
    chunkAssembler,
    journal: params.journal,
    isDetaching: params.isDetaching,
    reconcile: params.reconcile,
    releaseTransient: params.releaseTransient,
    onMoreBindings: params.onMoreBindings,
    requestReplayPage: params.requestReplayPage,
    applyEvent: params.applyEvent,
    sendAck: (ack, timeoutMs) => params.sendAttachAck(ack, timeoutMs),
  });
}
