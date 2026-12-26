import { open } from 'node:fs/promises';
import { usageLimits } from '../model.ts';

export interface StreamLinesOptions {
  startOffset: number;
  /** Force reading from offset 0 (full rescan) while keeping watermark metadata for truncation checks. */
  forceFromStart?: boolean;
  maxLineBytes?: number;
  /** Optional ASCII/UTF-8 marker buffers; if provided, a line MUST contain at least one marker to be decoded and passed to `onLine`. */
  markers?: readonly Buffer[];
  /**
   * Callback invoked if inode changed or file shrank (`size < startOffset`) before restarting from offset 0.
   */
  onTruncated?(): void;
  /**
   * Callback invoked for each complete line matching `markers`.
   * Return `'stop_before'` to stop advancing the watermark before this line (e.g., for in-progress trailing lines).
   */
  onLine(line: string, lineStartOffset: number, lineEndOffset: number): void | 'stop_before';
}

export interface StreamLinesResult {
  inode: string;
  fileSize: number;
  mtimeMs: number;
  nextOffset: number;
  truncated: boolean;
  skippedOversizedLines: number;
  scannedLines: number;
  matchedLines: number;
}

const CHUNK_SIZE = 64 * 1024;

function matchesAnyMarker(buf: Buffer, markers?: readonly Buffer[]): boolean {
  if (!markers || markers.length === 0) return true;
  for (let i = 0; i < markers.length; i++) {
    if (buf.includes(markers[i])) return true;
  }
  return false;
}

/**
 * High-performance byte-offset incremental JSONL tail scanner.
 * - Reads in 64 KiB chunks directly from `startOffset`
 * - Detects inode change or file truncation (`size < startOffset`) and auto-resets to 0
 * - Skips lines exceeding `maxLineBytes` (default 16 MiB) without allocating oversized strings
 * - Pre-screens raw UTF-8 Buffer slices against literal markers before decoding or JSON.parse
 * - Never advances `nextOffset` past an incomplete trailing line without `\n`
 */
export async function streamLinesIncremental(
  filePath: string,
  prevInode: string | undefined,
  opts: StreamLinesOptions,
): Promise<StreamLinesResult> {
  const maxLineBytes = opts.maxLineBytes ?? usageLimits.maxLineBytes;
  const handle = await open(filePath, 'r');
  try {
    const st = await handle.stat();
    const inode = String(st.ino);
    const fileSize = st.size;
    const mtimeMs = Math.floor(st.mtimeMs);
    const truncated =
      (prevInode !== undefined && prevInode !== inode) || fileSize < opts.startOffset;
    if (truncated || opts.forceFromStart) opts.onTruncated?.();
    let readPos = truncated || opts.forceFromStart ? 0 : opts.startOffset;
    let committedOffset = readPos;
    let skippedOversizedLines = 0;
    let scannedLines = 0;
    let matchedLines = 0;

    if (readPos >= fileSize) {
      return {
        inode,
        fileSize,
        mtimeMs,
        nextOffset: readPos,
        truncated,
        skippedOversizedLines: 0,
        scannedLines: 0,
        matchedLines: 0,
      };
    }

    const chunkBuf = Buffer.allocUnsafe(CHUNK_SIZE);
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let lineStartOffset = readPos;
    let skippingOversized = false;
    let haltedOffset: number | null = null;

    while (readPos < fileSize && haltedOffset === null) {
      const { bytesRead } = await handle.read(chunkBuf, 0, CHUNK_SIZE, readPos);
      if (bytesRead <= 0) break;

      let sliceStart = 0;
      while (sliceStart < bytesRead && haltedOffset === null) {
        const nlIndex = chunkBuf.indexOf(0x0a, sliceStart);
        if (nlIndex === -1 || nlIndex >= bytesRead) {
          // Remainder of chunk has no newline; accumulate unless already oversized.
          const partLen = bytesRead - sliceStart;
          if (!skippingOversized) {
            if (lineBytes + partLen > maxLineBytes) {
              lineChunks = [];
              lineBytes = 0;
              skippingOversized = true;
            } else {
              lineChunks.push(Buffer.from(chunkBuf.subarray(sliceStart, bytesRead)));
              lineBytes += partLen;
            }
          }
          break;
        }

        // Complete line found ending at `nlIndex`
        const partLen = nlIndex - sliceStart;
        const lineEndOffset = readPos + nlIndex + 1;
        scannedLines++;

        if (skippingOversized || lineBytes + partLen > maxLineBytes) {
          skippedOversizedLines++;
          lineChunks = [];
          lineBytes = 0;
          skippingOversized = false;
          committedOffset = lineEndOffset;
        } else {
          let fullBuf: Buffer;
          if (lineChunks.length === 0) {
            fullBuf = chunkBuf.subarray(sliceStart, nlIndex);
          } else {
            if (partLen > 0) {
              lineChunks.push(Buffer.from(chunkBuf.subarray(sliceStart, nlIndex)));
            }
            fullBuf = Buffer.concat(lineChunks, lineBytes + partLen);
            lineChunks = [];
            lineBytes = 0;
          }
          // Strip trailing \r if CRLF
          if (fullBuf.length > 0 && fullBuf[fullBuf.length - 1] === 0x0d) {
            fullBuf = fullBuf.subarray(0, fullBuf.length - 1);
          }
          if (fullBuf.length > 0 && matchesAnyMarker(fullBuf, opts.markers)) {
            matchedLines++;
            const action = opts.onLine(fullBuf.toString('utf8'), lineStartOffset, lineEndOffset);
            if (action === 'stop_before') {
              haltedOffset = lineStartOffset;
              break;
            }
          }
          committedOffset = lineEndOffset;
        }

        lineStartOffset = lineEndOffset;
        sliceStart = nlIndex + 1;
      }

      readPos += bytesRead;
    }

    return {
      inode,
      fileSize,
      mtimeMs,
      nextOffset: haltedOffset !== null ? haltedOffset : committedOffset,
      truncated,
      skippedOversizedLines,
      scannedLines,
      matchedLines,
    };
  } finally {
    await handle.close();
  }
}
