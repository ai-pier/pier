import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_BROKER_REPLAY_BATCH_BYTES,
  type BrokerEventEnvelope,
  type BrokerReplayChunk,
} from './runtime-broker-protocol.ts';
import { isDurableBrokerEvent } from './runtime-broker-ack.ts';
import { sliceBrokerEventChunk } from './runtime-broker-event-chunking.ts';
import { measureBrokerWireJsonBytes } from './runtime-broker-peer.ts';

export {
  BrokerChunkAssembler,
  sliceAllBrokerEventChunks,
  sliceBrokerEventChunk,
} from './runtime-broker-event-chunking.ts';

const SPOOL_READ_CHUNK_BYTES = 64 * 1024;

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
  /** Optional observer invoked on every bounded spool read chunk (for diagnostics and tests). */
  onSpoolRead?: (info: { path: string; bytesRead: number }) => void;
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
  nextChunkSeq?: number;
  nextChunkIndex?: number;
}

export interface BrokerReplayPageOptions {
  afterSeq?: number;
  maxBytes?: number;
  maxEvents?: number;
  chunkIndex?: number;
  /** Event sequence bound to `chunkIndex`; mismatches reset safely to chunk 0 of the next event. */
  chunkSeq?: number;
  /** Fixed envelope byte budget for chunking oversized single events (invariant across chunks). */
  chunkMaxBytes?: number;
}

export interface BoundedEventReadResult {
  events: BrokerEventEnvelope[];
  bytes: number;
  exceeded: boolean;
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
  /** Stream-read unacked events strictly bounded by `maxBytes` of wire-encoded JSON, stopping immediately on overflow. */
  readEventsUpToBytes(afterSeq: number, maxBytes: number): BoundedEventReadResult;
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

    readEventsUpToBytes: (afterSeq: number, remainingBytes: number): BoundedEventReadResult => {
      const floorSeq = Math.max(ackedSeq, Math.max(0, Math.trunc(afterSeq)));
      const budget = Math.max(0, Math.trunc(remainingBytes));
      if (budget === 0) {
        return { events: [], bytes: 0, exceeded: hasEventsAfter(floorSeq) };
      }
      const frames: BrokerEventEnvelope[] = [];
      let usedBytes = 0;

      for (const seg of spilledSegments) {
        if (seg.lastSeq <= floorSeq) continue;
        let allLinesUnacked = seg.firstSeq > floorSeq;
        const fd = openSync(seg.path, 'r');
        try {
          const readBuf = Buffer.allocUnsafe(SPOOL_READ_CHUNK_BYTES);
          let lineParts: Buffer[] = [];
          let lineBytes = 0;

          const commitLine = (rawLine: Buffer): { ok: true } | { ok: false; bytes: number } => {
            if (rawLine.byteLength === 0) return { ok: true };
            const lineStr = rawLine.toString('utf8');
            const parsed = JSON.parse(lineStr) as BrokerEventEnvelope;
            if (parsed.seq >= floorSeq) allLinesUnacked = true;
            if (parsed.seq <= floorSeq) return { ok: true };
            const sep = frames.length > 0 ? 1 : 0;
            const wireBytes = measureBrokerWireJsonBytes(lineStr);
            const nextBytes = usedBytes + sep + wireBytes;
            if (nextBytes > budget) return { ok: false, bytes: nextBytes };
            frames.push(parsed);
            usedBytes = nextBytes;
            return { ok: true };
          };

          for (;;) {
            const n = readSync(fd, readBuf, 0, SPOOL_READ_CHUNK_BYTES, null);
            if (n === 0) break;
            options.onSpoolRead?.({ path: seg.path, bytesRead: n });
            const chunk = readBuf.subarray(0, n);
            let start = 0;
            while (start < n) {
              const nl = chunk.indexOf(0x0a, start);
              const hasNewline = nl !== -1;
              const end = hasNewline ? nl : n;
              const sliceLen = end - start;
              if (sliceLen > 0) {
                lineBytes += sliceLen;
                if (allLinesUnacked) {
                  const sep = frames.length > 0 ? 1 : 0;
                  if (usedBytes + sep + lineBytes > budget) {
                    return { events: [], bytes: usedBytes + sep + lineBytes, exceeded: true };
                  }
                }
                lineParts.push(Buffer.from(chunk.subarray(start, end)));
              }
              if (hasNewline) {
                const rawLine =
                  lineParts.length === 0
                    ? Buffer.alloc(0)
                    : lineParts.length === 1
                      ? lineParts[0]!
                      : Buffer.concat(lineParts, lineBytes);
                lineParts = [];
                lineBytes = 0;
                const outcome = commitLine(rawLine);
                if (!outcome.ok) {
                  return { events: [], bytes: outcome.bytes, exceeded: true };
                }
                start = nl + 1;
              } else {
                start = n;
              }
            }
          }
          if (lineParts.length > 0) {
            const rawLine =
              lineParts.length === 1 ? lineParts[0]! : Buffer.concat(lineParts, lineBytes);
            const outcome = commitLine(rawLine);
            if (!outcome.ok) {
              return { events: [], bytes: outcome.bytes, exceeded: true };
            }
          }
        } finally {
          closeSync(fd);
        }
      }

      for (let node = head; node; node = node.next) {
        if (node.event.seq <= floorSeq) continue;
        const sep = frames.length > 0 ? 1 : 0;
        if (usedBytes + sep + node.bytes > budget) {
          return { events: [], bytes: usedBytes + sep + node.bytes, exceeded: true };
        }
        const wireBytes = measureBrokerWireJsonBytes(JSON.stringify(node.event));
        const nextBytes = usedBytes + sep + wireBytes;
        if (nextBytes > budget) {
          return { events: [], bytes: nextBytes, exceeded: true };
        }
        frames.push(node.event);
        usedBytes = nextBytes;
      }

      return { events: frames, bytes: usedBytes, exceeded: false };
    },

    replayPage: (pageOptions?: BrokerReplayPageOptions): BrokerReplayPage => {
      const rawAfterSeq = Math.max(0, Math.trunc(pageOptions?.afterSeq ?? 0));
      const floorSeq = Math.max(ackedSeq, rawAfterSeq);
      const rawChunkIndex = Math.max(0, Math.trunc(pageOptions?.chunkIndex ?? 0));
      const rawChunkSeq =
        typeof pageOptions?.chunkSeq === 'number' &&
        Number.isInteger(pageOptions.chunkSeq) &&
        pageOptions.chunkSeq > 0
          ? pageOptions.chunkSeq
          : undefined;
      const maxBatchBytes = Math.max(
        256,
        Math.trunc(pageOptions?.maxBytes ?? DEFAULT_BROKER_REPLAY_BATCH_BYTES),
      );
      const chunkMaxBytes = Math.max(256, Math.trunc(pageOptions?.chunkMaxBytes ?? maxBatchBytes));
      const maxBatchEvents = Math.max(
        1,
        Math.trunc(pageOptions?.maxEvents ?? Number.MAX_SAFE_INTEGER),
      );

      // Bind non-zero chunk continuation strictly to the originating event seq so an ACK
      // advancing past that event always restarts the next unacked event cleanly at chunk 0.
      const resolveChunkIndexFor = (targetSeq: number): number => {
        if (rawChunkIndex <= 0) return 0;
        if (rawChunkSeq !== undefined) {
          return targetSeq === rawChunkSeq ? rawChunkIndex : 0;
        }
        if (ackedSeq > rawAfterSeq) return 0;
        return targetSeq === rawAfterSeq + 1 || activeChunkCache?.seq === targetSeq
          ? rawChunkIndex
          : 0;
      };

      const buildChunkPage = (
        meta: { epoch: string; seq: number },
        utf8: Buffer,
        chunkIndex: number,
      ): BrokerReplayPage => {
        const chunk = sliceBrokerEventChunk(meta, chunkIndex, chunkMaxBytes, utf8);
        if (chunk.chunkIndex + 1 < chunk.totalChunks) {
          activeChunkCache = { epoch: meta.epoch, seq: meta.seq, utf8 };
          return {
            events: [],
            replayChunk: chunk,
            hasMore: true,
            nextAfterSeq: meta.seq - 1,
            nextChunkSeq: meta.seq,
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

      if (rawChunkIndex > 0 && activeChunkCache && activeChunkCache.seq === floorSeq + 1) {
        const cachedIndex = resolveChunkIndexFor(activeChunkCache.seq);
        if (cachedIndex > 0) {
          return buildChunkPage(activeChunkCache, activeChunkCache.utf8, cachedIndex);
        }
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
          const targetChunkIndex = resolveChunkIndexFor(parsed.seq);
          if (frames.length === 0 && (targetChunkIndex > 0 || nextBytes > maxBatchBytes)) {
            const utf8 =
              activeChunkCache?.seq === parsed.seq
                ? activeChunkCache.utf8
                : Buffer.from(line, 'utf8');
            return buildChunkPage(parsed, utf8, targetChunkIndex);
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
        const targetChunkIndex = resolveChunkIndexFor(node.event.seq);
        if (frames.length === 0 && (targetChunkIndex > 0 || nextBytes > maxBatchBytes)) {
          const utf8 =
            activeChunkCache?.seq === node.event.seq
              ? activeChunkCache.utf8
              : Buffer.from(JSON.stringify(node.event), 'utf8');
          return buildChunkPage(node.event, utf8, targetChunkIndex);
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
