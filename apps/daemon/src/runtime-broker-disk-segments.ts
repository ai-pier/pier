import { closeSync, openSync, readSync } from 'node:fs';
import type { BrokerEventEnvelope, BrokerReplayChunk } from './runtime-broker-protocol.ts';
import type { BrokerReplayPage } from './runtime-broker-event-buffer.ts';
import { measureBrokerWireJsonBytes } from './runtime-broker-peer.ts';

export type SpoolReadObserver = (info: { path: string; bytesRead: number }) => void;

export interface SpilledEventIndexEntry {
  readonly seq: number;
  readonly epoch: string;
  /** Exact UTF-8 byte offset of this NDJSON line from the start of the spool file. */
  readonly offset: number;
  /** Exact UTF-8 byte length of the serialized JSON line (excluding trailing LF). */
  readonly byteLength: number;
  /** Exact UTF-8 wire byte length after `BrokerPeer` escaping (`\u2028`/`\u2029`). */
  readonly wireByteLength: number;
}

export interface SpilledSegment {
  readonly path: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly frameCount: number;
  readonly durableCount: number;
  readonly entries: readonly SpilledEventIndexEntry[];
}

export interface SpilledSegmentPayload {
  readonly content: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly durableCount: number;
  readonly entries: readonly SpilledEventIndexEntry[];
}

/**
 * Serialize a contiguous batch of buffered events into NDJSON while recording exact
 * `(seq, offset, byteLength, wireByteLength)` index entries so subsequent reads can skip
 * acknowledged entries and enforce byte budgets before allocating or parsing event bodies.
 */
export function buildSpilledSegmentPayload(
  batch: readonly { readonly event: BrokerEventEnvelope; readonly durable: boolean }[],
): SpilledSegmentPayload {
  if (batch.length === 0) {
    throw new RangeError('Cannot build an empty broker spool segment');
  }
  const parts: string[] = [];
  const entries: SpilledEventIndexEntry[] = [];
  let offset = 0;
  let durableCount = 0;

  for (const item of batch) {
    const json = JSON.stringify(item.event);
    const byteLength = Buffer.byteLength(json, 'utf8');
    const wireByteLength = measureBrokerWireJsonBytes(json);
    entries.push({
      seq: item.event.seq,
      epoch: item.event.epoch,
      offset,
      byteLength,
      wireByteLength,
    });
    parts.push(json);
    offset += byteLength + 1;
    if (item.durable) durableCount += 1;
  }

  return {
    content: parts.join('\n') + '\n',
    firstSeq: batch[0]!.event.seq,
    lastSeq: batch[batch.length - 1]!.event.seq,
    durableCount,
    entries,
  };
}

/** Binary-search the first entry index strictly greater than `floorSeq`. */
export function findFirstSegmentEntryIndexAfter(
  entries: readonly SpilledEventIndexEntry[],
  floorSeq: number,
): number {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid]!.seq <= floorSeq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function findFirstSegmentEntryAfter(
  segment: SpilledSegment,
  floorSeq: number,
): SpilledEventIndexEntry | undefined {
  if (segment.lastSeq <= floorSeq) return undefined;
  const idx = findFirstSegmentEntryIndexAfter(segment.entries, floorSeq);
  return idx < segment.entries.length ? segment.entries[idx] : undefined;
}

function readExactSegmentSlice(
  fd: number,
  path: string,
  offset: number,
  byteLength: number,
  onSpoolRead?: SpoolReadObserver,
): Buffer {
  if (byteLength <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(byteLength);
  let bytesReadTotal = 0;
  while (bytesReadTotal < byteLength) {
    const n = readSync(
      fd,
      buf,
      bytesReadTotal,
      byteLength - bytesReadTotal,
      offset + bytesReadTotal,
    );
    if (n <= 0) {
      throw new Error(
        `Unexpected EOF reading broker spool segment ${path} at offset ${offset + bytesReadTotal}`,
      );
    }
    onSpoolRead?.({ path, bytesRead: n });
    bytesReadTotal += n;
  }
  return buf;
}

/**
 * Slice one bounded base64 `BrokerReplayChunk` directly from a spilled segment file by
 * reading only the `[start, end)` byte range of the requested chunk (matching
 * `sliceBrokerEventChunk` byte-for-byte without allocating or parsing the full event).
 */
export function readSpilledEventChunk(params: {
  fd: number;
  path: string;
  entry: SpilledEventIndexEntry;
  chunkIndex: number;
  chunkMaxBytes: number;
  onSpoolRead?: SpoolReadObserver;
}): BrokerReplayChunk {
  const { fd, path, entry, chunkIndex, chunkMaxBytes, onSpoolRead } = params;
  const overhead =
    Buffer.byteLength(
      JSON.stringify({
        epoch: entry.epoch,
        seq: entry.seq,
        chunkIndex: 999_999,
        totalChunks: 999_999,
        encoding: 'base64',
        data: '',
      }),
      'utf8',
    ) + 64;
  const maxBase64Chars = Math.max(64, Math.trunc(chunkMaxBytes) - overhead);
  const rawSliceBytes = Math.max(48, Math.floor(maxBase64Chars / 4) * 3);
  const totalChunks = Math.max(1, Math.ceil(entry.byteLength / rawSliceBytes));
  const safeIndex = Math.max(0, Math.min(Math.trunc(chunkIndex), totalChunks - 1));
  const start = safeIndex * rawSliceBytes;
  const end = Math.min(entry.byteLength, start + rawSliceBytes);
  const sliceBuf = readExactSegmentSlice(fd, path, entry.offset + start, end - start, onSpoolRead);
  return {
    epoch: entry.epoch,
    seq: entry.seq,
    chunkIndex: safeIndex,
    totalChunks,
    encoding: 'base64',
    data: sliceBuf.toString('base64'),
  };
}

/** Read all unacked events (`seq > ackedSeq`) from a segment, skipping ACKed entries without I/O. */
export function readSegmentAllUnacked(
  segment: SpilledSegment,
  ackedSeq: number,
  onSpoolRead?: SpoolReadObserver,
): BrokerEventEnvelope[] {
  if (segment.lastSeq <= ackedSeq) return [];
  const startIndex = findFirstSegmentEntryIndexAfter(segment.entries, ackedSeq);
  if (startIndex >= segment.entries.length) return [];

  const frames: BrokerEventEnvelope[] = [];
  const fd = openSync(segment.path, 'r');
  try {
    for (let i = startIndex; i < segment.entries.length; i += 1) {
      const entry = segment.entries[i]!;
      if (entry.seq <= ackedSeq) continue;
      const rawLine = readExactSegmentSlice(
        fd,
        segment.path,
        entry.offset,
        entry.byteLength,
        onSpoolRead,
      );
      frames.push(JSON.parse(rawLine.toString('utf8')) as BrokerEventEnvelope);
    }
    return frames;
  } finally {
    closeSync(fd);
  }
}

/**
 * Indexed bounded read for legacy single-frame attach: skips `seq <= floorSeq` without I/O
 * and checks exact `wireByteLength` against `budget` before opening/reading/allocating/parsing.
 */
export function readSegmentEventsUpToBytes(params: {
  segment: SpilledSegment;
  floorSeq: number;
  budget: number;
  frames: BrokerEventEnvelope[];
  usedBytes: number;
  onSpoolRead?: SpoolReadObserver;
}): { exceeded: false; usedBytes: number } | { exceeded: true; bytes: number } {
  const { segment, floorSeq, budget, frames, onSpoolRead } = params;
  let usedBytes = params.usedBytes;
  if (segment.lastSeq <= floorSeq) return { exceeded: false, usedBytes };
  const startIndex = findFirstSegmentEntryIndexAfter(segment.entries, floorSeq);
  if (startIndex >= segment.entries.length) return { exceeded: false, usedBytes };

  let fd: number | undefined;
  try {
    for (let i = startIndex; i < segment.entries.length; i += 1) {
      const entry = segment.entries[i]!;
      if (entry.seq <= floorSeq) continue;
      const sep = frames.length > 0 ? 1 : 0;
      const nextBytes = usedBytes + sep + entry.wireByteLength;
      if (nextBytes > budget) {
        return { exceeded: true, bytes: nextBytes };
      }
      if (fd === undefined) {
        fd = openSync(segment.path, 'r');
      }
      const rawLine = readExactSegmentSlice(
        fd,
        segment.path,
        entry.offset,
        entry.byteLength,
        onSpoolRead,
      );
      frames.push(JSON.parse(rawLine.toString('utf8')) as BrokerEventEnvelope);
      usedBytes = nextBytes;
    }
    return { exceeded: false, usedBytes };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export type SegmentReplayStepResult =
  | { kind: 'continue'; batchBytes: number }
  | { kind: 'page'; page: BrokerReplayPage };

/**
 * Indexed paginated replay read over a spilled segment: skips `seq <= floorSeq` without I/O
 * and checks `entry.byteLength` against `maxBatchBytes` / `chunkMaxBytes` before allocating
 * buffers, reading disk bodies, or calling `JSON.parse`.
 */
export function readSegmentReplayPage(params: {
  segment: SpilledSegment;
  floorSeq: number;
  maxBatchBytes: number;
  chunkMaxBytes: number;
  maxBatchEvents: number;
  allowDeferFirst: boolean;
  forceChunk: boolean;
  frames: BrokerEventEnvelope[];
  batchBytes: number;
  resolveChunkIndexFor: (seq: number) => number;
  hasEventsAfter: (seq: number) => boolean;
  onSpoolRead?: SpoolReadObserver;
}): SegmentReplayStepResult {
  const {
    segment,
    floorSeq,
    maxBatchBytes,
    chunkMaxBytes,
    maxBatchEvents,
    allowDeferFirst,
    forceChunk,
    frames,
    resolveChunkIndexFor,
    hasEventsAfter,
    onSpoolRead,
  } = params;
  let batchBytes = params.batchBytes;
  if (segment.lastSeq <= floorSeq) return { kind: 'continue', batchBytes };
  const startIndex = findFirstSegmentEntryIndexAfter(segment.entries, floorSeq);
  if (startIndex >= segment.entries.length) return { kind: 'continue', batchBytes };

  let fd: number | undefined;
  const ensureOpen = (): number => {
    if (fd === undefined) fd = openSync(segment.path, 'r');
    return fd;
  };
  try {
    for (let i = startIndex; i < segment.entries.length; i += 1) {
      const entry = segment.entries[i]!;
      if (entry.seq <= floorSeq) continue;
      const nextBytes = batchBytes + entry.byteLength + 2;
      const targetChunkIndex = resolveChunkIndexFor(entry.seq);

      if (frames.length === 0) {
        const mustChunk =
          targetChunkIndex > 0 ||
          forceChunk ||
          nextBytes > chunkMaxBytes ||
          (nextBytes > maxBatchBytes && !allowDeferFirst);
        if (mustChunk) {
          const chunk = readSpilledEventChunk({
            fd: ensureOpen(),
            path: segment.path,
            entry,
            chunkIndex: targetChunkIndex,
            chunkMaxBytes,
            onSpoolRead,
          });
          if (chunk.chunkIndex + 1 < chunk.totalChunks) {
            return {
              kind: 'page',
              page: {
                events: [],
                replayChunk: chunk,
                hasMore: true,
                nextAfterSeq: entry.seq - 1,
                nextChunkSeq: entry.seq,
                nextChunkIndex: chunk.chunkIndex + 1,
              },
            };
          }
          const moreAfter = hasEventsAfter(entry.seq);
          return {
            kind: 'page',
            page: {
              events: [],
              replayChunk: chunk,
              hasMore: moreAfter,
              ...(moreAfter ? { nextAfterSeq: entry.seq } : {}),
            },
          };
        }
        if (nextBytes > maxBatchBytes) {
          return {
            kind: 'page',
            page: {
              events: [],
              hasMore: true,
              nextAfterSeq: floorSeq,
            },
          };
        }
      } else if (nextBytes > maxBatchBytes || frames.length >= maxBatchEvents) {
        return {
          kind: 'page',
          page: {
            events: frames,
            hasMore: true,
            nextAfterSeq: frames[frames.length - 1]!.seq,
          },
        };
      }

      const rawLine = readExactSegmentSlice(
        ensureOpen(),
        segment.path,
        entry.offset,
        entry.byteLength,
        onSpoolRead,
      );
      frames.push(JSON.parse(rawLine.toString('utf8')) as BrokerEventEnvelope);
      batchBytes = nextBytes;
    }
    return { kind: 'continue', batchBytes };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
