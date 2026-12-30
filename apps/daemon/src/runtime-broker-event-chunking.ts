import { PierError } from '@ai-pier/core';
import type { BrokerEventEnvelope, BrokerReplayChunk } from './runtime-broker-protocol.ts';

/** Deterministic per-epoch chunk reassembler for oversized durable `BrokerEventEnvelope`s. */
export class BrokerChunkAssembler {
  private epoch = '';
  private readonly pending = new Map<number, { totalChunks: number; parts: Buffer[] }>();

  reset(epoch: string): void {
    this.epoch = epoch;
    this.pending.clear();
  }

  /** Drop any buffered partial chunks belonging to already-acknowledged sequence numbers (`<= seq`). */
  discardUpTo(seq: number): void {
    if (!Number.isFinite(seq) || seq <= 0) return;
    for (const pendingSeq of this.pending.keys()) {
      if (pendingSeq <= seq) {
        this.pending.delete(pendingSeq);
      }
    }
  }

  push(chunk: BrokerReplayChunk): BrokerEventEnvelope | undefined {
    if (chunk.epoch !== this.epoch) {
      throw new PierError('broker_epoch', '托管事件分片来自其他进程。', 409);
    }
    if (
      !Number.isInteger(chunk.seq) ||
      chunk.seq <= 0 ||
      !Number.isInteger(chunk.totalChunks) ||
      chunk.totalChunks < 1 ||
      !Number.isInteger(chunk.chunkIndex) ||
      chunk.chunkIndex < 0 ||
      chunk.chunkIndex >= chunk.totalChunks
    ) {
      throw new PierError('broker_replay_corrupt', '托管事件分片元数据无效。', 502);
    }
    let entry = this.pending.get(chunk.seq);
    if (chunk.chunkIndex === 0) {
      entry = { totalChunks: chunk.totalChunks, parts: [] };
      this.pending.set(chunk.seq, entry);
    } else if (
      !entry ||
      entry.totalChunks !== chunk.totalChunks ||
      entry.parts.length !== chunk.chunkIndex
    ) {
      this.pending.delete(chunk.seq);
      throw new PierError('broker_replay_corrupt', '托管事件分片顺序错乱或不完整。', 502);
    }
    entry.parts.push(Buffer.from(chunk.data, chunk.encoding === 'utf8' ? 'utf8' : 'base64'));
    if (entry.parts.length < entry.totalChunks) return undefined;
    this.pending.delete(chunk.seq);
    const parsed = JSON.parse(Buffer.concat(entry.parts).toString('utf8')) as BrokerEventEnvelope;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.epoch !== this.epoch ||
      parsed.seq !== chunk.seq
    ) {
      throw new PierError('broker_replay_corrupt', '重组后的托管事件信封校验失败。', 502);
    }
    return parsed;
  }
}

/**
 * Slice a serialized `BrokerEventEnvelope` UTF-8 payload into a deterministic base64
 * `BrokerReplayChunk` strictly fitting within `maxChunkEnvelopeBytes`.
 */
export function sliceBrokerEventChunk(
  meta: { epoch: string; seq: number },
  chunkIndex: number,
  maxChunkEnvelopeBytes: number,
  utf8: Buffer,
): BrokerReplayChunk {
  const overhead =
    Buffer.byteLength(
      JSON.stringify({
        epoch: meta.epoch,
        seq: meta.seq,
        chunkIndex: 999_999,
        totalChunks: 999_999,
        encoding: 'base64',
        data: '',
      }),
      'utf8',
    ) + 64;
  const maxBase64Chars = Math.max(64, Math.trunc(maxChunkEnvelopeBytes) - overhead);
  const rawSliceBytes = Math.max(48, Math.floor(maxBase64Chars / 4) * 3);
  const totalChunks = Math.max(1, Math.ceil(utf8.byteLength / rawSliceBytes));
  const safeIndex = Math.max(0, Math.min(Math.trunc(chunkIndex), totalChunks - 1));
  const start = safeIndex * rawSliceBytes;
  const end = Math.min(utf8.byteLength, start + rawSliceBytes);
  return {
    epoch: meta.epoch,
    seq: meta.seq,
    chunkIndex: safeIndex,
    totalChunks,
    encoding: 'base64',
    data: utf8.subarray(start, end).toString('base64'),
  };
}

/** Split an oversized live `BrokerEventEnvelope` into all ordered chunks fitting `maxChunkEnvelopeBytes`. */
export function sliceAllBrokerEventChunks(
  event: BrokerEventEnvelope,
  maxChunkEnvelopeBytes: number,
): BrokerReplayChunk[] {
  const utf8 = Buffer.from(JSON.stringify(event), 'utf8');
  const first = sliceBrokerEventChunk(event, 0, maxChunkEnvelopeBytes, utf8);
  const chunks: BrokerReplayChunk[] = [first];
  for (let i = 1; i < first.totalChunks; i += 1) {
    chunks.push(sliceBrokerEventChunk(event, i, maxChunkEnvelopeBytes, utf8));
  }
  return chunks;
}
