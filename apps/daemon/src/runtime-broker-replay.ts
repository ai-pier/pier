import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type {
  BrokerAttachment,
  BrokerBinding,
  BrokerBindingMutation,
  BrokerEventEnvelope,
  BrokerOperationRecord,
  BrokerReplayPageResult,
  BrokerRuntimeFailure,
} from './runtime-broker-protocol.ts';
import {
  sliceAllBrokerEventChunks,
  type BrokerEventBuffer,
  type BrokerEventMeta,
} from './runtime-broker-event-buffer.ts';
import {
  encodeBrokerWireFrame,
  measureBrokerResponseFrameBytes,
  type BrokerPeer,
} from './runtime-broker-peer.ts';

export { BrokerChunkAssembler } from './runtime-broker-event-buffer.ts';
export {
  applyBrokerAttachmentWithReplay,
  buildPaginatedBrokerAttachRequest,
  drainBrokerReplayPages,
  resolveBrokerNotification,
  type BrokerAckPayload,
  type ReplayPageRequester,
} from './runtime-broker-replay-client.ts';

const ATTACH_REPLAY_META_HEADROOM_BYTES = 256;

type ReleasedOperationRef = { requestId: string; claimToken?: string };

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

function legacySingleFrameReject(): BoundedAttachOutcome {
  return {
    ok: false,
    error: new PierError(
      'broker_version',
      '当前积压回放超出旧客户端单帧上限，请升级客户端以支持分页回放后再连接。',
      409,
    ),
  };
}

function chunkedReplayUnsupportedError(message: string): PierError {
  return new PierError('broker_version', message, 409);
}

/**
 * Determine whether the next unacked event strictly requires chunked replay against an
 * independent standard replay page (`standardPageBudget` & standalone `maxFrameBytes`),
 * never against the reduced first-frame headroom remaining after attach state.
 */
function eventRequiresChunkedReplay(params: {
  events: BrokerEventBuffer;
  nextMeta: BrokerEventMeta;
  epoch: string;
  maxFrameBytes: number;
  standardPageBudget: number;
}): boolean {
  const { events, nextMeta, epoch, maxFrameBytes, standardPageBudget } = params;
  if (nextMeta.bytes + 2 > standardPageBudget) return true;
  const hasMore = events.hasEventsAfter(nextMeta.seq);
  const standaloneShellBytes = measureBrokerResponseFrameBytes({
    epoch,
    events: [],
    hasMore,
    ...(hasMore ? { nextAfterSeq: nextMeta.seq } : {}),
  });
  return standaloneShellBytes + nextMeta.wireBytes > maxFrameBytes;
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
 *
 * Capability negotiation:
 * - Legacy clients (`supportsPaginatedReplay !== true`): bounded streaming event read stops
 *   immediately on first overflow and rejects with `broker_version` (409) without loading the
 *   entire disk backlog into memory.
 * - Paginated-only clients (`supportsPaginatedReplay === true`, `supportsChunkedReplay !== true`):
 *   receive ordinary event pagination when safe, or are explicitly rejected with `broker_version`
 *   (409) whenever chunked single-event replay or `stateCursor` pagination is required.
 * - Full clients (`supportsPaginatedReplay === true && supportsChunkedReplay === true`): support
 *   normal pagination, `replayChunk` streaming, and deferred `stateCursor` pagination.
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
  supportsChunkedReplay?: boolean;
  maxFrameBytes: number;
  replayBatchBytes: number;
  pendingUpgrade: boolean;
  reloadRecommended: boolean;
}): BoundedAttachOutcome {
  const { epoch, brokerVersion, bindings, runtimeFailures, bindingMutations, activeOperations } =
    params;
  const { settledOperations, releasedOperations, events, supportsPaginatedReplay } = params;
  const { maxFrameBytes, replayBatchBytes, pendingUpgrade, reloadRecommended } = params;
  const canChunkReplay = supportsPaginatedReplay && params.supportsChunkedReplay === true;
  const baseMeta = {
    epoch,
    brokerVersion,
    capabilities: {
      cancelCall: true,
      paginatedReplay: true,
      chunkedReplay: true,
      inputBinding: true,
    },
    ...(runtimeFailures.length ? { runtimeFailures } : {}),
    pendingUpgrade,
    reloadRecommended,
  };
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

  if (!supportsPaginatedReplay) {
    if (baseBytes > maxFrameBytes) {
      return legacySingleFrameReject();
    }
    const bounded = events.readEventsUpToBytes(0, maxFrameBytes - baseBytes);
    if (bounded.exceeded) {
      return legacySingleFrameReject();
    }
    const fullSnapshot: BrokerAttachment = {
      ...fullStateBase,
      replayEvents: bounded.events,
    };
    if (measureBrokerResponseFrameBytes(fullSnapshot) > maxFrameBytes) {
      return legacySingleFrameReject();
    }
    return { ok: true, attachment: fullSnapshot, replayInProgress: false };
  }

  const standardPageBudget = safeChunkBudget(maxFrameBytes, replayBatchBytes);

  if (baseBytes + ATTACH_REPLAY_META_HEADROOM_BYTES <= maxFrameBytes) {
    const nextMeta = events.peekNextEventMeta(0);
    const firstNeedsChunk =
      nextMeta !== undefined &&
      eventRequiresChunkedReplay({
        events,
        nextMeta,
        epoch,
        maxFrameBytes,
        standardPageBudget,
      });
    if (firstNeedsChunk && !canChunkReplay) {
      return {
        ok: false,
        error: chunkedReplayUnsupportedError(
          '当前积压包含超过单帧上限的大事件，旧分页客户端不支持分片回放，请升级客户端后再连接。',
        ),
      };
    }

    const eventBudget = Math.min(
      replayBatchBytes,
      maxFrameBytes - baseBytes - ATTACH_REPLAY_META_HEADROOM_BYTES,
    );
    const canPackFirstFrame =
      nextMeta !== undefined &&
      eventBudget >= 512 &&
      (!firstNeedsChunk || eventBudget >= standardPageBudget);
    if (canPackFirstFrame) {
      const firstPage = events.replayPage({
        afterSeq: 0,
        maxBytes: eventBudget,
        chunkMaxBytes: standardPageBudget,
        forceChunk: firstNeedsChunk,
      });
      if (firstPage.replayChunk && !canChunkReplay) {
        return {
          ok: false,
          error: chunkedReplayUnsupportedError(
            '当前积压包含超过单帧上限的大事件，旧分页客户端不支持分片回放，请升级客户端后再连接。',
          ),
        };
      }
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
              ...(firstPage.nextChunkSeq !== undefined
                ? { replayNextChunkSeq: firstPage.nextChunkSeq }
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
    const hasEvents = nextMeta !== undefined;
    return {
      ok: true,
      attachment: {
        ...fullStateBase,
        ...(hasEvents
          ? { replayHasMore: true, replayNextAfterSeq: Math.max(0, nextMeta.seq - 1) }
          : {}),
      },
      replayInProgress: hasEvents,
    };
  }

  if (!canChunkReplay) {
    return {
      ok: false,
      error: chunkedReplayUnsupportedError(
        '当前托管状态超出单帧上限，旧分页客户端不支持状态分页回放，请升级客户端后再连接。',
      ),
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
  chunkSeq?: number;
  stateCursor?: string;
  requestedMaxBytes?: number;
  pendingState?: PendingAttachState;
  events: BrokerEventBuffer;
  supportsChunkedReplay?: boolean;
  maxFrameBytes: number;
  replayBatchBytes: number;
}): { result: BrokerReplayPageResult; pendingState?: PendingAttachState } {
  const {
    epoch,
    afterSeq,
    chunkIndex,
    chunkSeq,
    stateCursor,
    requestedMaxBytes,
    pendingState,
    events,
  } = params;
  const { maxFrameBytes, replayBatchBytes } = params;
  const supportsChunked = params.supportsChunkedReplay === true;

  if (stateCursor) {
    if (!supportsChunked) {
      throw chunkedReplayUnsupportedError(
        '旧分页客户端不支持托管状态分页回放，请升级客户端后再连接。',
      );
    }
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
  if (!supportsChunked) {
    const nextMeta = events.peekNextEventMeta(afterSeq);
    if (
      nextMeta &&
      eventRequiresChunkedReplay({
        events,
        nextMeta,
        epoch,
        maxFrameBytes,
        standardPageBudget: batchLimit,
      })
    ) {
      throw chunkedReplayUnsupportedError(
        '当前积压包含超过单帧上限的大事件，旧分页客户端不支持分片回放，请升级客户端后再连接。',
      );
    }
  }
  let page = events.replayPage({
    afterSeq,
    maxBytes: batchLimit,
    chunkIndex,
    chunkSeq,
    chunkMaxBytes,
    allowDeferFirst: false,
  });
  if (page.replayChunk && !supportsChunked) {
    throw chunkedReplayUnsupportedError(
      '当前积压包含超过单帧上限的大事件，旧分页客户端不支持分片回放，请升级客户端后再连接。',
    );
  }
  let result: BrokerReplayPageResult = {
    epoch,
    events: [...page.events],
    ...(page.replayChunk ? { replayChunk: page.replayChunk } : {}),
    hasMore: page.hasMore,
    ...(page.nextAfterSeq !== undefined ? { nextAfterSeq: page.nextAfterSeq } : {}),
    ...(page.nextChunkSeq !== undefined ? { nextChunkSeq: page.nextChunkSeq } : {}),
    ...(page.nextChunkIndex !== undefined ? { nextChunkIndex: page.nextChunkIndex } : {}),
  };
  while (result.events.length > 1 && measureBrokerResponseFrameBytes(result) > maxFrameBytes) {
    result.events.pop();
    result.hasMore = true;
    result.nextAfterSeq = result.events.at(-1)!.seq;
  }
  if (result.events.length === 1 && measureBrokerResponseFrameBytes(result) > maxFrameBytes) {
    if (!supportsChunked) {
      throw chunkedReplayUnsupportedError(
        '当前积压包含超过单帧上限的大事件，旧分页客户端不支持分片回放，请升级客户端后再连接。',
      );
    }
    const oversizedSeq = result.events[0]!.seq;
    page = events.replayPage({
      afterSeq: oversizedSeq - 1,
      maxBytes: 256,
      chunkIndex: 0,
      chunkSeq: oversizedSeq,
      chunkMaxBytes,
      allowDeferFirst: false,
      forceChunk: true,
    });
    result = {
      epoch,
      events: [],
      ...(page.replayChunk ? { replayChunk: page.replayChunk } : {}),
      hasMore: page.hasMore,
      ...(page.nextAfterSeq !== undefined ? { nextAfterSeq: page.nextAfterSeq } : {}),
      ...(page.nextChunkSeq !== undefined ? { nextChunkSeq: page.nextChunkSeq } : {}),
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
