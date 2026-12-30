// Derived from Persona. See packages/react/licenses/NOTICE.txt.
// Streaming Markdown in chunks (ported from cindy's streamingMarkdownChunks): the text is cut at top-level blank lines,
// so the chunks before the last are sealed and keep their parse and DOM (React.memo); only the growing last one is
// parsed again at each update.

export interface Chunk {
  /** Where it starts in the text: its React key and its fade state's key. */
  start: number;
  content: string;
}

export interface Fence {
  marker: string;
  length: number;
}

export interface IncrementalChunkState {
  readonly source: string;
  readonly chunks: readonly Chunk[];
  readonly wholeDocument: boolean;
  /** Start offset of the last (still-growing) chunk. Always outside fences/math when > 0. */
  readonly tailStart: number;
}

export interface OpenFenceInfo {
  language: string;
  code: string;
}

const STREAMING_PLAIN_FENCE_THRESHOLD = 240;

// A line that continues the block above it: indented, a list item (also one with no text yet, a "2." or "-" alone on
// its line, which is still the list's next item) or a quote.
const continues = (line: string) =>
  /^[\t ]/.test(line) || /^(?:[-+*]|\d{1,9}[.)])(?:[\t ]|$)/.test(line) || line.startsWith('>');

// The growing last line may still become a list item (a "2" before its "."): no cut before it until it says (#1966).
const mayContinue = (line: string) => /^(?:[-+*]|\d{1,9}[.)]?)$/.test(line);

/** A code fence line (``` or ~~~, up to 3 spaces in): its character, length and what follows it. */
export function fenceRun(line: string): { marker: string; length: number; rest: string } | null {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  return m ? { marker: m[1][0], length: m[1].length, rest: m[2] } : null;
}

/** Whether a fence line closes the open fence `f`. */
export const closes = (f: Fence, run: { marker: string; length: number; rest: string }) =>
  run.marker === f.marker && run.length >= f.length && !run.rest.trim();

/**
 * Text whose parts depend on each other across blocks stays one chunk: reference definitions ([x]: url, used above
 * them), HTML blocks. (cindy also keeps several headings together for their ids; headings here have none.)
 */
function needsWholeDocument(md: string): boolean {
  return (
    /^ {0,3}\[(?:\\[^\r\n]|[^\]\\\r\n])+\]:/m.test(md) ||
    /^ {0,3}<(?:!--|\?|!\[CDATA\[|![A-Za-z]|\/?[A-Za-z][A-Za-z0-9-]*(?:[\t />]|$))/m.test(md)
  );
}

/**
 * Scans `md` starting at `fromOffset` (which must be a top-level chunk boundary outside any
 * open fence or math block) and returns cut offsets > `fromOffset`.
 */
function scanCutsFrom(md: string, fromOffset: number): number[] {
  const cuts: number[] = [];
  let pending: number | null = null;
  let fence: Fence | null = null;
  let math = false;
  for (let start = fromOffset; start <= md.length; ) {
    const nl = md.indexOf('\n', start);
    const end = nl < 0 ? md.length : nl;
    const line = md.slice(start, end).replace(/\r$/, '');
    if (pending !== null && line.trim()) {
      if (!continues(line) && !(nl < 0 && mayContinue(line))) cuts.push(pending);
      pending = null;
    }
    const run = fenceRun(line);
    if (run) fence = !fence ? run : closes(fence, run) ? null : fence;
    // (one still open is \$\$ here: normalizeMath escapes a $$ until its closing one is written)
    else if (!fence && /^ {0,3}(?:\$\$|\\\$\\\$)[\t ]*$/.test(line)) math = !math;
    // a \[ … \] block still being written: normalizeMath makes it $$ … $$ only once its \] is there
    else if (!fence && /^ {0,3}\\\[[\t ]*$/.test(line)) math = true;
    else if (!fence && /^ {0,3}\\\][\t ]*$/.test(line)) math = false;
    if (!fence && !math && !line.trim() && nl >= 0) pending = nl + 1;
    if (nl < 0) break;
    start = nl + 1;
  }
  return cuts;
}

function buildChunksFromCuts(md: string, fromOffset: number, cuts: readonly number[]): Chunk[] {
  const out: Chunk[] = [];
  let at = fromOffset;
  for (const c of cuts) {
    if (c <= at || c > md.length) continue;
    out.push({ start: at, content: md.slice(at, c) });
    at = c;
  }
  out.push({ start: at, content: md.slice(at) });
  return out;
}

/**
 * The sealed top-level blocks and the growing tail. A cut is a blank line outside code fences and $$ blocks whose next
 * non-blank line starts a new top-level block (not an indented, list or quote continuation).
 */
export function splitChunks(md: string): Chunk[] {
  if ((!md.includes('\n\n') && !md.includes('\r\n\r\n')) || needsWholeDocument(md)) {
    return [{ start: 0, content: md }];
  }
  const cuts = scanCutsFrom(md, 0);
  if (!cuts.length) return [{ start: 0, content: md }];
  return buildChunksFromCuts(md, 0, cuts);
}

/**
 * Prefix-preserving incremental chunker for streaming Markdown.
 * When `md` appends to `prev.source`, sealed prefix chunks keep their exact object references
 * and only the active tail from `prev.tailStart` is scanned — avoiding O(N) prefix rescans
 * on every streaming token while staying 100% semantically identical to `splitChunks(md)`.
 */
export function splitChunksIncremental(
  prev: IncrementalChunkState | null,
  md: string,
): IncrementalChunkState {
  if (prev && prev.source === md) return prev;

  if (prev && !prev.wholeDocument && prev.source.length > 0 && md.startsWith(prev.source)) {
    // Check only the newly appended lines (from the start of the last line of prev.source)
    // for whole-document constructs (reference definitions or raw HTML blocks).
    const prevLastNl = prev.source.lastIndexOf('\n');
    const checkFrom = prevLastNl < 0 ? 0 : prevLastNl + 1;
    if (needsWholeDocument(md.slice(checkFrom))) {
      return {
        source: md,
        chunks: [{ start: 0, content: md }],
        wholeDocument: true,
        tailStart: 0,
      };
    }

    const tailSlice = md.slice(prev.tailStart);
    if (!tailSlice.includes('\n\n') && !tailSlice.includes('\r\n\r\n')) {
      const prefix = prev.chunks.slice(0, -1);
      const nextTail: Chunk = { start: prev.tailStart, content: tailSlice };
      return {
        source: md,
        chunks: [...prefix, nextTail],
        wholeDocument: false,
        tailStart: prev.tailStart,
      };
    }

    const newCuts = scanCutsFrom(md, prev.tailStart);
    const tailChunks = buildChunksFromCuts(md, prev.tailStart, newCuts);
    const prefix = prev.chunks.slice(0, -1);
    const chunks = prefix.length ? [...prefix, ...tailChunks] : tailChunks;
    return {
      source: md,
      chunks,
      wholeDocument: false,
      tailStart: chunks[chunks.length - 1]?.start ?? 0,
    };
  }

  const wholeDocument = needsWholeDocument(md);
  if (wholeDocument || (!md.includes('\n\n') && !md.includes('\r\n\r\n'))) {
    return {
      source: md,
      chunks: [{ start: 0, content: md }],
      wholeDocument,
      tailStart: 0,
    };
  }
  const cuts = scanCutsFrom(md, 0);
  const chunks = cuts.length ? buildChunksFromCuts(md, 0, cuts) : [{ start: 0, content: md }];
  return {
    source: md,
    chunks,
    wholeDocument: false,
    tailStart: chunks[chunks.length - 1]?.start ?? 0,
  };
}

/**
 * Detects an unclosed long fenced code block at the start of a growing tail chunk.
 * While streaming, rendering this as lightweight plain text avoids re-parsing a huge
 * AST on every token; once the closing fence arrives or streaming ends, full Markdown
 * rendering resumes automatically.
 */
export function detectOpenLongFence(content: string): OpenFenceInfo | null {
  if (content.length < STREAMING_PLAIN_FENCE_THRESHOLD) return null;
  const firstNl = content.indexOf('\n');
  if (firstNl < 0) return null;
  const firstLine = content.slice(0, firstNl).replace(/\r$/, '');
  const open = fenceRun(firstLine);
  if (!open) return null;
  const language = open.rest.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? '';
  // Check whether any subsequent line closes the fence.
  for (let pos = firstNl + 1; pos <= content.length; ) {
    const nl = content.indexOf('\n', pos);
    const end = nl < 0 ? content.length : nl;
    const line = content.slice(pos, end).replace(/\r$/, '');
    const run = fenceRun(line);
    if (run && closes(open, run)) return null;
    if (nl < 0) break;
    pos = nl + 1;
  }
  return {
    language,
    code: content.slice(firstNl + 1),
  };
}
