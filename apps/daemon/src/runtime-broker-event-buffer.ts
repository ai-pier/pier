import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PierError } from '@ai-pier/core';
import {
  DEFAULT_BROKER_REPLAY_BATCH_BYTES,
  type BrokerEventEnvelope,
  type BrokerReplayChunk,
} from './runtime-broker-protocol.ts';
import { isDurableBrokerEvent } from './runtime-broker-ack.ts';

/** Deterministic per-epoch chunk reassembler for oversized durable `BrokerEventEnvelope`s. */
export class BrokerChunkAssembler {
  private epoch = '';
  private readonly pending = new Map<number, { totalChunks: number; parts: Buffer[] }>();

  reset(epoch: string): void {
    this.epoch = epoch;
    this.pending.clear();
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

function isExpendableEvent(event: BrokerEventEnvelope): boolean {
  return event.type === 'stream_update'
    ? event.update.type === 'delta'
    : Boolean(event.change.liveText) && !isDurableBrokerEvent(event);
}

// Only text deltas are expendable. Receipts and binding changes have independent ACKs.
export const EVENT_BUFFER_MAX_FRAMES = 8000;
export const EVENT_BUFFER_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_SPILL_BATCH_FRAMES = 256;

export interface EventBufferOptions {
  /** Optional isolated directory for spilling excess unacked durable frames to disk. */
  spoolDir?: string;
  maxMemoryFrames?: number;
  maxMemoryBytes?: number;
  spillBatchFrames?: number;
  /** Optional writer override for deterministic fault-injection tests (defaults to `writeFileSync`). */
  writeSpoolFile?: (path: string, content: string) => void;
}

interface BufferedEventNode {
  event: BrokerEventEnvelope;
  bytes: number;
  expendable: boolean;
  durable: boolean;
  prev: BufferedEventNode | null;
  next: BufferedEventNode | null;
}

interface SpilledSegment {
  path: string;
  firstSeq: number;
  lastSeq: number;
  frameCount: number;
  durableCount: number;
}

export interface BrokerReplayPage {
  events: BrokerEventEnvelope[];
  replayChunk?: BrokerReplayChunk;
  hasMore: boolean;
  nextAfterSeq?: number;
  nextChunkIndex?: number;
}

export interface BrokerReplayPageOptions {
  afterSeq?: number;
  maxBytes?: number;
  maxEvents?: number;
  chunkIndex?: number;
  /** Fixed envelope byte budget for chunking oversized single events (invariant across chunks). */
  chunkMaxBytes?: number;
}

export interface BrokerEventBuffer {
  push(event: BrokerEventEnvelope): void;
  acknowledge(seq: number): void;
  durableCount(): number;
  memoryFrames(): number;
  memoryBytes(): number;
  spilledFrames(): number;
  isBackpressured(): boolean;
  hasEventsAfter(afterSeq: number): boolean;
  replay(): BrokerEventEnvelope[];
  replayPage(options?: BrokerReplayPageOptions): BrokerReplayPage;
  close(): void;
}

/**
 * Ordered, memory-bounded replay buffer with optional disk spill for durable frames.
 *
 * - Expendable frames (text deltas) are evicted first in O(1) when memory exceeds budget.
 * - Unacked durable frames are never dropped; when memory exceeds budget and no expendable
 *   frames remain, oldest contiguous chunks spill to private NDJSON spool files so resident
 *   memory stays bounded even under 9,000+ unacked durable frames.
 */
export function eventBuffer(options: EventBufferOptions = {}): BrokerEventBuffer {
  const maxFrames = Math.max(1, options.maxMemoryFrames ?? EVENT_BUFFER_MAX_FRAMES);
  const maxBytes = Math.max(1024, options.maxMemoryBytes ?? EVENT_BUFFER_MAX_BYTES);
  const spillBatch = Math.max(
    1,
    Math.min(options.spillBatchFrames ?? DEFAULT_SPILL_BATCH_FRAMES, maxFrames),
  );
  const spoolDir = options.spoolDir;
  const writeSpool =
    options.writeSpoolFile ??
    ((path: string, content: string) =>
      writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 }));

  let head: BufferedEventNode | null = null;
  let tail: BufferedEventNode | null = null;
  const expendable = new Set<BufferedEventNode>();
  let length = 0;
  let bytes = 0;
  let inMemoryDurable = 0;

  const spilledSegments: SpilledSegment[] = [];
  let spilledFrameCount = 0;
  let spilledDurableCount = 0;
  let ackedSeq = 0;
  let segmentCounter = 0;
  let spoolDirReady = false;
  let spillBackpressure = false;
  let activeChunkCache: { epoch: string; seq: number; utf8: Buffer } | undefined;

  function hasEventsAfter(afterSeq: number): boolean {
    const floorSeq = Math.max(ackedSeq, Math.max(0, Math.trunc(afterSeq)));
    if (tail && tail.event.seq > floorSeq) return true;
    if (
      spilledSegments.length > 0 &&
      spilledSegments[spilledSegments.length - 1]!.lastSeq > floorSeq
    ) {
      return true;
    }
    return false;
  }

  if (spoolDir) {
    // Clean any stale spool from a crashed prior broker instance.
    try {
      rmSync(spoolDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors when directory does not exist.
    }
  }

  function unlink(node: BufferedEventNode): void {
    if (node.prev) node.prev.next = node.next;
    else head = node.next;
    if (node.next) node.next.prev = node.prev;
    else tail = node.prev;
    node.prev = null;
    node.next = null;
    expendable.delete(node);
    length -= 1;
    bytes -= node.bytes;
    if (node.durable) inMemoryDurable -= 1;
  }

  function ensureSpoolDir(): void {
    if (spoolDirReady || !spoolDir) return;
    mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
    spoolDirReady = true;
  }

  function spillOldestChunk(): boolean {
    if (!spoolDir || !head) return false;
    ensureSpoolDir();
    const batch: BufferedEventNode[] = [];
    let cursor: BufferedEventNode | null = head;
    while (cursor && batch.length < spillBatch) {
      batch.push(cursor);
      cursor = cursor.next;
    }
    if (!batch.length) return false;

    const firstSeq = batch[0]!.event.seq;
    const lastSeq = batch[batch.length - 1]!.event.seq;
    segmentCounter += 1;
    const path = join(
      spoolDir,
      `spool-${String(segmentCounter).padStart(8, '0')}-${firstSeq}-${lastSeq}.ndjson`,
    );
    const lines = batch.map((node) => JSON.stringify(node.event)).join('\n') + '\n';
    try {
      writeSpool(path, lines);
    } catch (error) {
      removeSegmentFile(path);
      spillBackpressure = true;
      throw error;
    }
    spillBackpressure = false;

    let chunkDurable = 0;
    for (const node of batch) {
      if (node.durable) chunkDurable += 1;
      unlink(node);
    }
    spilledSegments.push({
      path,
      firstSeq,
      lastSeq,
      frameCount: batch.length,
      durableCount: chunkDurable,
    });
    spilledFrameCount += batch.length;
    spilledDurableCount += chunkDurable;
    return true;
  }

  function removeSegmentFile(path: string): void {
    try {
      unlinkSync(path);
    } catch {
      // Already removed or broker shutting down.
    }
  }

  return {
    push(event: BrokerEventEnvelope) {
      const durable = isDurableBrokerEvent(event);
      const isExpendable = isExpendableEvent(event);
      // Under sustained disk spill failure (e.g. ENOSPC), shed non-durable frames immediately
      // while never dropping unacknowledged durable frames.
      if (spillBackpressure && !durable) {
        return;
      }
      const size = Buffer.byteLength(JSON.stringify(event));
      const node: BufferedEventNode = {
        event,
        bytes: size,
        expendable: isExpendable,
        durable,
        prev: tail,
        next: null,
      };
      if (tail) tail.next = node;
      else head = node;
      tail = node;
      length += 1;
      bytes += size;
      if (durable) inMemoryDurable += 1;
      if (node.expendable) expendable.add(node);

      while (length > maxFrames || bytes > maxBytes) {
        const victim = expendable.keys().next().value as BufferedEventNode | undefined;
        if (victim) {
          unlink(victim);
          continue;
        }
        if (!spillOldestChunk()) break;
      }
    },

    acknowledge(seq: number) {
      if (seq > ackedSeq) ackedSeq = seq;
      if (activeChunkCache && activeChunkCache.seq <= ackedSeq) {
        activeChunkCache = undefined;
      }
      while (spilledSegments.length > 0 && spilledSegments[0]!.lastSeq <= ackedSeq) {
        const seg = spilledSegments.shift()!;
        spilledFrameCount -= seg.frameCount;
        spilledDurableCount -= seg.durableCount;
        removeSegmentFile(seg.path);
      }
      while (head && head.event.seq <= ackedSeq) unlink(head);
      if (length <= maxFrames && bytes <= maxBytes) {
        spillBackpressure = false;
      }
    },

    durableCount: () => spilledDurableCount + inMemoryDurable,
    memoryFrames: () => length,
    memoryBytes: () => bytes,
    spilledFrames: () => spilledFrameCount,
    isBackpressured: () => spillBackpressure,
    hasEventsAfter,

    replay: () => {
      const frames: BrokerEventEnvelope[] = [];
      for (const seg of spilledSegments) {
        const raw = readFileSync(seg.path, 'utf8');
        for (const line of raw.split('\n')) {
          if (!line) continue;
          const parsed = JSON.parse(line) as BrokerEventEnvelope;
          if (parsed.seq > ackedSeq) frames.push(parsed);
        }
      }
      for (let node = head; node; node = node.next) {
        if (node.event.seq > ackedSeq) frames.push(node.event);
      }
      return frames;
    },

    replayPage: (pageOptions?: BrokerReplayPageOptions): BrokerReplayPage => {
      const floorSeq = Math.max(ackedSeq, Math.max(0, Math.trunc(pageOptions?.afterSeq ?? 0)));
      const requestedChunkIndex = Math.max(0, Math.trunc(pageOptions?.chunkIndex ?? 0));
      const maxBatchBytes = Math.max(
        256,
        Math.trunc(pageOptions?.maxBytes ?? DEFAULT_BROKER_REPLAY_BATCH_BYTES),
      );
      const chunkMaxBytes = Math.max(256, Math.trunc(pageOptions?.chunkMaxBytes ?? maxBatchBytes));
      const maxBatchEvents = Math.max(
        1,
        Math.trunc(pageOptions?.maxEvents ?? Number.MAX_SAFE_INTEGER),
      );

      const buildChunkPage = (
        meta: { epoch: string; seq: number },
        utf8: Buffer,
      ): BrokerReplayPage => {
        const chunk = sliceBrokerEventChunk(meta, requestedChunkIndex, chunkMaxBytes, utf8);
        if (chunk.chunkIndex + 1 < chunk.totalChunks) {
          activeChunkCache = { epoch: meta.epoch, seq: meta.seq, utf8 };
          return {
            events: [],
            replayChunk: chunk,
            hasMore: true,
            nextAfterSeq: meta.seq - 1,
            nextChunkIndex: chunk.chunkIndex + 1,
          };
        }
        if (activeChunkCache?.seq === meta.seq) {
          activeChunkCache = undefined;
        }
        const moreAfter = hasEventsAfter(meta.seq);
        return {
          events: [],
          replayChunk: chunk,
          hasMore: moreAfter,
          ...(moreAfter ? { nextAfterSeq: meta.seq } : {}),
        };
      };

      if (requestedChunkIndex > 0 && activeChunkCache && activeChunkCache.seq === floorSeq + 1) {
        return buildChunkPage(activeChunkCache, activeChunkCache.utf8);
      }

      const frames: BrokerEventEnvelope[] = [];
      let batchBytes = 0;

      for (const seg of spilledSegments) {
        if (seg.lastSeq <= floorSeq) continue;
        const raw = readFileSync(seg.path, 'utf8');
        for (const line of raw.split('\n')) {
          if (!line) continue;
          const parsed = JSON.parse(line) as BrokerEventEnvelope;
          if (parsed.seq <= floorSeq) continue;
          const lineBytes = Buffer.byteLength(line, 'utf8');
          const nextBytes = batchBytes + lineBytes + 2;
          if (frames.length === 0 && (requestedChunkIndex > 0 || nextBytes > maxBatchBytes)) {
            const utf8 =
              activeChunkCache?.seq === parsed.seq
                ? activeChunkCache.utf8
                : Buffer.from(line, 'utf8');
            return buildChunkPage(parsed, utf8);
          }
          if (frames.length > 0 && (nextBytes > maxBatchBytes || frames.length >= maxBatchEvents)) {
            return {
              events: frames,
              hasMore: true,
              nextAfterSeq: frames[frames.length - 1]!.seq,
            };
          }
          frames.push(parsed);
          batchBytes = nextBytes;
        }
      }

      for (let node = head; node; node = node.next) {
        if (node.event.seq <= floorSeq) continue;
        const nextBytes = batchBytes + node.bytes + 2;
        if (frames.length === 0 && (requestedChunkIndex > 0 || nextBytes > maxBatchBytes)) {
          const utf8 =
            activeChunkCache?.seq === node.event.seq
              ? activeChunkCache.utf8
              : Buffer.from(JSON.stringify(node.event), 'utf8');
          return buildChunkPage(node.event, utf8);
        }
        if (frames.length > 0 && (nextBytes > maxBatchBytes || frames.length >= maxBatchEvents)) {
          return {
            events: frames,
            hasMore: true,
            nextAfterSeq: frames[frames.length - 1]!.seq,
          };
        }
        frames.push(node.event);
        batchBytes = nextBytes;
      }

      return {
        events: frames,
        hasMore: false,
      };
    },

    close() {
      activeChunkCache = undefined;
      while (spilledSegments.length > 0) {
        const seg = spilledSegments.shift()!;
        removeSegmentFile(seg.path);
      }
      spilledFrameCount = 0;
      spilledDurableCount = 0;
      if (spoolDir && spoolDirReady) {
        try {
          rmSync(spoolDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on shutdown.
        }
        spoolDirReady = false;
      }
    },
  };
}
