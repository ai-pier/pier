import { open } from 'node:fs/promises';
import { usageLimits } from '../model.ts';

export interface StreamLinesOptions {
  startOffset: number;
  /** Force reading from offset 0 (full rescan) while keeping watermark metadata for truncation checks. */
  forceFromStart?: boolean;
  /**
   * Validate JSON object syntax on every complete non-empty non-oversized line even when `markers`
   * does not match (default `true`). Prevents corrupt non-marker lines like `{broken}` from passing
   * silently into destructive full-file replacement.
   */
  validateAllLines?: boolean;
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
  /** Number of non-oversized lines that failed basic JSON object framing (or non-JSON trailing garbage). */
  malformedLines: number;
  /** True when an incomplete (unterminated) trailing line remains at EOF. */
  hasIncompleteTrailingLine: boolean;
}

const CHUNK_SIZE = 64 * 1024;

function trimAsciiWhitespace(buf: Buffer): Buffer {
  let start = 0;
  let end = buf.length;
  while (start < end && (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0d)) {
    start++;
  }
  while (end > start && (buf[end - 1] === 0x20 || buf[end - 1] === 0x09 || buf[end - 1] === 0x0d)) {
    end--;
  }
  return start === 0 && end === buf.length ? buf : buf.subarray(start, end);
}

function isValidJsonObjectLine(buf: Buffer): boolean {
  const trimmed = trimAsciiWhitespace(buf);
  if (trimmed.length === 0) return true;
  if (trimmed.length < 2 || trimmed[0] !== 0x7b || trimmed[trimmed.length - 1] !== 0x7d) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed.toString('utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function looksLikeJsonObjectPrefix(chunks: readonly Buffer[]): boolean {
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      if (b === 0x20 || b === 0x09 || b === 0x0d) continue;
      return b === 0x7b;
    }
  }
  return true;
}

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
    let malformedLines = 0;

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
        malformedLines: 0,
        hasIncompleteTrailingLine: false,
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
          if (fullBuf.length > 0) {
            const trimmed = trimAsciiWhitespace(fullBuf);
            if (trimmed.length > 0) {
              const framed =
                trimmed.length >= 2 && trimmed[0] === 0x7b && trimmed[trimmed.length - 1] === 0x7d;
              if (!framed) {
                malformedLines++;
              } else if (matchesAnyMarker(trimmed, opts.markers)) {
                matchedLines++;
                const action = opts.onLine(
                  trimmed.toString('utf8'),
                  lineStartOffset,
                  lineEndOffset,
                );
                if (action === 'stop_before') {
                  haltedOffset = lineStartOffset;
                  break;
                }
              } else if (opts.validateAllLines !== false && !isValidJsonObjectLine(trimmed)) {
                malformedLines++;
              }
            }
          }
          committedOffset = lineEndOffset;
        }

        lineStartOffset = lineEndOffset;
        sliceStart = nlIndex + 1;
      }

      readPos += bytesRead;
    }

    const hasIncompleteTrailingLine = haltedOffset === null && (lineBytes > 0 || skippingOversized);
    if (haltedOffset === null && skippingOversized) {
      skippedOversizedLines++;
    }
    if (haltedOffset === null && lineBytes > 0 && !looksLikeJsonObjectPrefix(lineChunks)) {
      malformedLines++;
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
      malformedLines,
      hasIncompleteTrailingLine,
    };
  } finally {
    await handle.close();
  }
}
