import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_BROKER_REPLAY_BATCH_BYTES,
  type BrokerEventEnvelope,
} from './runtime-broker-protocol.ts';
import { isDurableBrokerEvent } from './runtime-broker-ack.ts';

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
  hasMore: boolean;
  nextAfterSeq?: number;
}

export interface BrokerReplayPageOptions {
  afterSeq?: number;
  maxBytes?: number;
  maxEvents?: number;
}

export interface BrokerEventBuffer {
  push(event: BrokerEventEnvelope): void;
  acknowledge(seq: number): void;
  durableCount(): number;
  memoryFrames(): number;
  memoryBytes(): number;
  spilledFrames(): number;
  isBackpressured(): boolean;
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
      const maxBatchBytes = Math.max(
        256,
        Math.trunc(pageOptions?.maxBytes ?? DEFAULT_BROKER_REPLAY_BATCH_BYTES),
      );
      const maxBatchEvents = Math.max(
        1,
        Math.trunc(pageOptions?.maxEvents ?? Number.MAX_SAFE_INTEGER),
      );
      const frames: BrokerEventEnvelope[] = [];
      let batchBytes = 0;
      let hasMore = false;

      const tryAppend = (event: BrokerEventEnvelope, eventBytes: number): boolean => {
        const nextBytes = batchBytes + eventBytes + 2;
        if (frames.length > 0 && (nextBytes > maxBatchBytes || frames.length >= maxBatchEvents)) {
          hasMore = true;
          return false;
        }
        frames.push(event);
        batchBytes = nextBytes;
        return true;
      };

      for (const seg of spilledSegments) {
        if (seg.lastSeq <= floorSeq) continue;
        const raw = readFileSync(seg.path, 'utf8');
        for (const line of raw.split('\n')) {
          if (!line) continue;
          const parsed = JSON.parse(line) as BrokerEventEnvelope;
          if (parsed.seq <= floorSeq) continue;
          if (!tryAppend(parsed, Buffer.byteLength(line, 'utf8'))) {
            return {
              events: frames,
              hasMore: true,
              nextAfterSeq: frames[frames.length - 1]!.seq,
            };
          }
        }
      }

      for (let node = head; node; node = node.next) {
        if (node.event.seq <= floorSeq) continue;
        if (!tryAppend(node.event, node.bytes)) {
          return {
            events: frames,
            hasMore: true,
            nextAfterSeq: frames[frames.length - 1]!.seq,
          };
        }
      }

      return {
        events: frames,
        hasMore,
        ...(hasMore && frames.length > 0 ? { nextAfterSeq: frames[frames.length - 1]!.seq } : {}),
      };
    },

    close() {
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
