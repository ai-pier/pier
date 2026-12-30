import {
  BROKER_ATTACH_TIMEOUT_MS,
  BROKER_CONTROL_TIMEOUT_MS,
  type BrokerAttachment,
  type BrokerEventEnvelope,
  type BrokerHost,
  type BrokerOperationRecord,
  type BrokerReplayPageResult,
} from './runtime-broker-protocol.ts';
import {
  applyBrokerAttachmentState,
  buildBrokerAttachRequest,
  replayBrokerSnapshotEvents,
  type BrokerEventAckTracker,
} from './runtime-broker-ack.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';

export function buildPaginatedBrokerAttachRequest(host: BrokerHost, hostVersion: string) {
  return {
    ...buildBrokerAttachRequest(host, hostVersion),
    supportsPaginatedReplay: true,
  };
}

/**
 * Drain remaining paginated broker replay batches after the initial `broker.attach`
 * snapshot when the broker's unacked replay backlog exceeded the per-frame byte budget.
 *
 * Each batch is applied in strict sequence order and ACKed immediately after durable
 * persistence so the broker can progressively reclaim memory and disk-spilled segments
 * without ever constructing an oversized (>16 MiB) IPC frame.
 */
export async function drainBrokerReplayPages(params: {
  snapshot: BrokerAttachment;
  ackTracker: BrokerEventAckTracker;
  isDetaching: () => boolean;
  requestReplayPage: (
    request: { epoch: string; afterSeq: number },
    timeoutMs: number,
  ) => Promise<BrokerReplayPageResult>;
  applyEvent: (event: BrokerEventEnvelope) => Promise<void>;
  sendAck: (ack: { epoch: string; seq: number }, timeoutMs: number) => Promise<unknown>;
}): Promise<number> {
  const { snapshot, ackTracker, isDetaching, requestReplayPage, applyEvent, sendAck } = params;
  if (!snapshot.replayHasMore) {
    return ackTracker.ackedSeq;
  }

  let hasMore = true;
  let nextAfterSeq =
    snapshot.replayNextAfterSeq ?? snapshot.replayEvents.at(-1)?.seq ?? ackTracker.ackedSeq;
  let lastAckedSeq = ackTracker.ackedSeq;

  while (hasMore && !ackTracker.isFrozen && !isDetaching()) {
    const page = await requestReplayPage(
      { epoch: snapshot.epoch, afterSeq: nextAfterSeq },
      BROKER_ATTACH_TIMEOUT_MS,
    );
    if (page.epoch !== snapshot.epoch) {
      throw new Error('托管回放分片来自其他进程。');
    }
    if (page.events.length === 0) {
      // Defensive termination guard against empty paginated responses.
      break;
    }

    await replayBrokerSnapshotEvents(ackTracker, page.events, applyEvent);

    if (ackTracker.ackedSeq > lastAckedSeq) {
      await sendAck({ epoch: snapshot.epoch, seq: ackTracker.ackedSeq }, BROKER_CONTROL_TIMEOUT_MS);
      lastAckedSeq = ackTracker.ackedSeq;
    }

    const pageTailSeq = page.events.at(-1)?.seq;
    const candidateNext = page.nextAfterSeq ?? pageTailSeq;
    if (candidateNext === undefined || candidateNext <= nextAfterSeq) {
      break;
    }
    nextAfterSeq = candidateNext;
    hasMore = page.hasMore;
  }

  return ackTracker.ackedSeq;
}

/**
 * Apply the initial `BrokerAttachment` state (bindings, operations, first replay batch, ACK)
 * and seamlessly drain any follow-up `broker.replay` pages when `snapshot.replayHasMore` is set.
 */
export async function applyBrokerAttachmentWithReplay(params: {
  snapshot: BrokerAttachment;
  journal: JournalStorage;
  events: EventStorage;
  ackTracker: BrokerEventAckTracker;
  isDetaching: () => boolean;
  setCursor(cursor: number): void;
  isOperationActive(id: string): boolean;
  reconcile(operation: BrokerOperationRecord): Promise<void>;
  releaseTransient(requestId: string, claimToken?: string): Promise<void>;
  applyEvent(event: BrokerEventEnvelope): Promise<void>;
  requestReplayPage(
    request: { epoch: string; afterSeq: number },
    timeoutMs: number,
  ): Promise<BrokerReplayPageResult>;
  sendAttachAck(
    ack: {
      epoch: string;
      seq: number;
      bindingSeq?: number;
      operations?: string[];
    },
    timeoutMs?: number,
  ): Promise<void>;
}): Promise<number> {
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
  if (!params.snapshot.replayHasMore) {
    return initialSeq;
  }
  return drainBrokerReplayPages({
    snapshot: params.snapshot,
    ackTracker: params.ackTracker,
    isDetaching: params.isDetaching,
    requestReplayPage: params.requestReplayPage,
    applyEvent: params.applyEvent,
    sendAck: (ack, timeoutMs) => params.sendAttachAck(ack, timeoutMs),
  });
}
