import { PierError } from '@ai-pier/core';
import {
  BROKER_ATTACH_TIMEOUT_MS,
  BROKER_CONTROL_TIMEOUT_MS,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerEventEnvelope,
  type BrokerHost,
  type BrokerNotification,
  type BrokerOperationRecord,
  type BrokerReplayChunk,
  type BrokerReplayPageResult,
} from './runtime-broker-protocol.ts';
import {
  applyBrokerAttachmentState,
  buildBrokerAttachRequest,
  replayBrokerSnapshotEvents,
  type BrokerEventAckTracker,
} from './runtime-broker-ack.ts';
import { BrokerChunkAssembler } from './runtime-broker-event-buffer.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';

export type ReplayPageRequester = (
  request: {
    epoch: string;
    afterSeq: number;
    chunkIndex?: number;
    chunkSeq?: number;
    stateCursor?: string;
  },
  timeoutMs: number,
) => Promise<BrokerReplayPageResult>;

export type BrokerAckPayload = {
  epoch: string;
  seq?: number;
  bindingSeq?: number;
  operations?: string[];
};

/** Build a modern `broker.attach` request advertising both event pagination and chunk/state replay. */
export function buildPaginatedBrokerAttachRequest(host: BrokerHost, hostVersion: string) {
  return {
    ...buildBrokerAttachRequest(host, hostVersion),
    supportsPaginatedReplay: true,
    supportsChunkedReplay: true,
  };
}

export function resolveBrokerNotification(
  message: BrokerNotification,
  assembler: BrokerChunkAssembler,
  ackedSeq?: number,
): BrokerNotification | undefined {
  if (message.method !== 'broker.event_chunk') return message;
  if (ackedSeq !== undefined && message.chunk.seq <= ackedSeq) {
    assembler.discardUpTo(ackedSeq);
    return undefined;
  }
  const assembled = assembler.push(message.chunk);
  return assembled ? { method: 'broker.event', event: assembled } : undefined;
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
    if (chunk.seq <= ackTracker.ackedSeq) {
      chunkAssembler.discardUpTo(ackTracker.ackedSeq);
      return;
    }
    const assembled = chunkAssembler.push(chunk);
    if (!assembled) return;
    await replayBrokerSnapshotEvents(ackTracker, [assembled], applyEvent);
    await ackIfAdvanced();
  };

  let stateCursor = snapshot.stateCursor;
  let hasMore = Boolean(snapshot.replayHasMore || stateCursor);
  let nextAfterSeq =
    snapshot.replayNextAfterSeq ?? snapshot.replayEvents.at(-1)?.seq ?? ackTracker.ackedSeq;
  let nextChunkSeq = snapshot.replayNextChunkSeq ?? snapshot.replayChunk?.seq;
  let nextChunkIndex = snapshot.replayNextChunkIndex ?? 0;

  const reconcileChunkCursorWithAck = () => {
    chunkAssembler.discardUpTo(ackTracker.ackedSeq);
    if (nextChunkIndex > 0) {
      const boundSeq = nextChunkSeq ?? nextAfterSeq + 1;
      if (ackTracker.ackedSeq >= boundSeq) {
        nextAfterSeq = Math.max(nextAfterSeq, ackTracker.ackedSeq);
        nextChunkSeq = undefined;
        nextChunkIndex = 0;
      }
    } else if (ackTracker.ackedSeq > nextAfterSeq) {
      nextAfterSeq = ackTracker.ackedSeq;
      nextChunkSeq = undefined;
    }
  };

  if (snapshot.replayChunk) await consumeChunk(snapshot.replayChunk);
  reconcileChunkCursorWithAck();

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
    nextChunkSeq = page.nextChunkSeq;
    nextChunkIndex = page.nextChunkIndex ?? 0;
    reconcileChunkCursorWithAck();
  }

  while (hasMore && !ackTracker.isFrozen && !isDetaching()) {
    const reqAfterSeq = nextAfterSeq;
    const reqChunkSeq = nextChunkIndex > 0 ? nextChunkSeq : undefined;
    const reqChunkIndex = nextChunkIndex;
    const page = await requestReplayPage(
      {
        epoch: snapshot.epoch,
        afterSeq: reqAfterSeq,
        ...(reqChunkIndex > 0
          ? {
              chunkIndex: reqChunkIndex,
              ...(reqChunkSeq !== undefined ? { chunkSeq: reqChunkSeq } : {}),
            }
          : {}),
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
    const candidateChunkSeq =
      candidateChunk > 0 ? (page.nextChunkSeq ?? page.replayChunk?.seq) : undefined;
    if (candidateSeq === undefined) break;

    const progressed =
      candidateSeq > reqAfterSeq ||
      (candidateSeq === reqAfterSeq &&
        candidateChunk > reqChunkIndex &&
        (reqChunkSeq === undefined || candidateChunkSeq === reqChunkSeq)) ||
      (candidateChunkSeq !== undefined &&
        reqChunkSeq !== undefined &&
        candidateChunkSeq > reqChunkSeq) ||
      ackTracker.ackedSeq > reqAfterSeq;
    if (!progressed) {
      throw new PierError('broker_replay_stalled', '托管回放分片游标未推进，已中止重放。', 502);
    }
    nextAfterSeq = candidateSeq;
    nextChunkSeq = candidateChunkSeq;
    nextChunkIndex = candidateChunk;
    hasMore = page.hasMore;
    reconcileChunkCursorWithAck();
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
    chunkAssembler,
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
