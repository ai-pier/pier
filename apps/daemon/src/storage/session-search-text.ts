import {
  parsePromptEnvelopes,
  type Detail,
  type Message,
  type SessionContentMatchRange,
} from '@ai-pier/core';

export const SESSION_SEARCH_MAX_MESSAGE_CHARS = 4_000;
export const SESSION_SEARCH_MAX_MESSAGES_PER_SESSION = 400;
export const SESSION_SEARCH_HEAD_USER_MESSAGES = 5;
export const SESSION_SEARCH_MAX_CODE_BLOCK_CHARS = 1_024;
export const SESSION_SEARCH_MAX_TERMS = 16;
export const SESSION_SEARCH_SNIPPET_CHARS = 160;
export const SESSION_SEARCH_SNIPPET_LEAD_CHARS = 60;

export interface SearchableMessageRow {
  messageId: string;
  role: 'user' | 'assistant';
  createdAt: string;
  content: string;
}

export interface ParsedSearchTerms {
  normalizedQuery: string;
  terms: string[];
  trigramTerms: string[];
  shortTerms: string[];
}

const DATA_URI_BASE64_RE = /data:[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{64,}/g;
const EMBEDDED_WIDGET_BLOCK_RE = /```(?:pier-html|persona-view)[^\n]*\n[\s\S]*?```/g;
const LONG_FENCED_DIFF_RE = /```diff[^\n]*\n[\s\S]{512,}?```/g;
const LONG_RAW_DIFF_RE = /^diff --git [^\n]+\n[\s\S]{512,}?(?=\n\n(?![+\-@ \\]|diff --git)|$)/gm;
const PIER_ENVELOPE_BLOCK_RE = /<pier-([a-z0-9-]+)(?:\s[^>]*)?>[\s\S]*?<\/pier-\1>/g;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Clip UTF-16 string to at most `maxChars` without splitting a surrogate pair. */
export function safeClipUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function stripLongFencedCodeBlocks(
  text: string,
  maxChars = SESSION_SEARCH_MAX_CODE_BLOCK_CHARS,
): string {
  if (!text.includes('```')) return text;
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const openIdx = text.indexOf('```', cursor);
    if (openIdx < 0) {
      out += text.slice(cursor);
      break;
    }
    let fenceLen = 3;
    while (openIdx + fenceLen < text.length && text.charCodeAt(openIdx + fenceLen) === 96) {
      fenceLen += 1;
    }
    const lineEnd = text.indexOf('\n', openIdx + fenceLen);
    if (lineEnd < 0) {
      out += text.slice(cursor);
      break;
    }
    if (text.slice(openIdx + fenceLen, lineEnd).includes('`')) {
      out += text.slice(cursor, openIdx + fenceLen);
      cursor = openIdx + fenceLen;
      continue;
    }
    const fence = '`'.repeat(fenceLen);
    let searchPos = lineEnd + 1;
    let closeIdx = -1;
    let closeEnd = -1;
    while (searchPos < text.length) {
      const idx = text.indexOf(fence, searchPos);
      if (idx < 0) break;
      let end = idx + fenceLen;
      while (end < text.length && text.charCodeAt(end) === 96) end += 1;
      const atLineStart = idx === lineEnd + 1 || text.charCodeAt(idx - 1) === 10;
      const afterEnd = end === text.length || text.charCodeAt(end) === 10;
      if (atLineStart || afterEnd) {
        closeIdx = idx;
        closeEnd = end;
        break;
      }
      searchPos = end;
    }
    out += text.slice(cursor, openIdx);
    if (closeIdx < 0) {
      const bodyLen = text.length - (lineEnd + 1);
      out += bodyLen > maxChars ? ' ' : text.slice(openIdx);
      cursor = text.length;
      break;
    }
    const bodyEnd =
      closeIdx > lineEnd + 1 && text.charCodeAt(closeIdx - 1) === 10 ? closeIdx - 1 : closeIdx;
    const bodyLen = bodyEnd - (lineEnd + 1);
    out += bodyLen > maxChars ? ' ' : text.slice(openIdx, closeEnd);
    cursor = closeEnd;
  }
  return out;
}

function sanitizeMessageText(message: Message): string {
  let raw = message.text;
  if (!raw) return '';
  if (message.role === 'user') {
    raw = parsePromptEnvelopes(raw).text;
    raw = raw.replace(PIER_ENVELOPE_BLOCK_RE, ' ');
  }
  raw = raw
    .replace(/\r\n?/g, '\n')
    .replace(DATA_URI_BASE64_RE, ' ')
    .replace(EMBEDDED_WIDGET_BLOCK_RE, ' ')
    .replace(LONG_FENCED_DIFF_RE, ' ')
    .replace(LONG_RAW_DIFF_RE, ' ');
  raw = stripLongFencedCodeBlocks(raw);
  const normalized = raw
    .normalize('NFKC')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  return safeClipUtf16(normalized, SESSION_SEARCH_MAX_MESSAGE_CHARS);
}

/**
 * Extract visible `user` and `assistant` prose messages eligible for full-text indexing.
 * Skips `system`, `tool`, reasoning/thinking, attachments, widgets, base64 blobs,
 * huge raw diffs, and oversized fenced code blocks.
 * When a session exceeds the per-session cap, retains the earliest user prompts (Head)
 * plus the newest messages (Tail) in chronological order without duplicates.
 */
export function extractSearchableMessages(detail: Detail): SearchableMessageRow[] {
  const deduped = new Map<string, SearchableMessageRow>();
  const fallbackAt = detail.session.updatedAt || '';
  for (const message of detail.messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (message.presentation) continue;
    if (!message.id) continue;
    const content = sanitizeMessageText(message);
    if (!content) continue;
    if (deduped.has(message.id)) deduped.delete(message.id);
    deduped.set(message.id, {
      messageId: message.id,
      role: message.role,
      createdAt: message.at ?? message.completedAt ?? fallbackAt,
      content,
    });
  }
  const rows = [...deduped.values()];
  if (rows.length <= SESSION_SEARCH_MAX_MESSAGES_PER_SESSION) return rows;
  const selected = new Set<number>();
  for (let i = 0; i < rows.length && selected.size < SESSION_SEARCH_HEAD_USER_MESSAGES; i += 1) {
    if (rows[i]!.role === 'user') selected.add(i);
  }
  for (
    let i = rows.length - 1;
    i >= 0 && selected.size < SESSION_SEARCH_MAX_MESSAGES_PER_SESSION;
    i -= 1
  ) {
    selected.add(i);
  }
  return [...selected].sort((a, b) => a - b).map((index) => rows[index]!);
}

/** Split and classify normalized query terms by Unicode code-point length for FTS5 trigram vs LIKE. */
export function parseSearchTerms(query: string): ParsedSearchTerms {
  const normalizedQuery = query.normalize('NFKC').trim();
  if (!normalizedQuery) {
    return { normalizedQuery: '', terms: [], trigramTerms: [], shortTerms: [] };
  }
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const raw of normalizedQuery.split(/\s+/u)) {
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(raw);
    if (terms.length >= SESSION_SEARCH_MAX_TERMS) break;
  }
  const trigramTerms: string[] = [];
  const shortTerms: string[] = [];
  for (const term of terms) {
    if ([...term].length >= 3) trigramTerms.push(term);
    else shortTerms.push(term);
  }
  return { normalizedQuery, terms, trigramTerms, shortTerms };
}

/** Wrap a single term as a quoted FTS5 phrase literal so metacharacters never break syntax. */
export function escapeFts5Phrase(term: string): string {
  return '"' + term.replaceAll('"', '""') + '"';
}

/** Escape SQL LIKE metacharacters (`\`, `%`, `_`) using `\` as the ESCAPE character. */
export function escapeSqlLike(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function mergeRanges(ranges: readonly SessionContentMatchRange[]): SessionContentMatchRange[] {
  if (ranges.length <= 1) return [...ranges];
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SessionContentMatchRange[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (next.start <= prev.end) {
      if (next.end > prev.end) prev.end = next.end;
    } else {
      merged.push({ start: next.start, end: next.end });
    }
  }
  return merged;
}

/** Collapse whitespace inside a short slice without any regex backtracking. */
function collapseSliceWhitespace(slice: string): string {
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < slice.length; i += 1) {
    const code = slice.charCodeAt(i);
    const isSpace =
      code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
    if (isSpace) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += slice[i]!;
      prevSpace = false;
    }
  }
  return prevSpace && out.endsWith(' ') ? out.slice(0, -1) : out;
}

function buildCaseFoldIndex(text: string): { lower: string; toOrig: number[] | null } {
  const lower = text.toLowerCase();
  if (lower.length === text.length) {
    return { lower, toOrig: null };
  }
  const toOrig: number[] = [];
  let lowerOut = '';
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const piece = text.slice(i, i + step).toLowerCase();
    for (let k = 0; k < piece.length; k += 1) {
      toOrig.push(i);
    }
    lowerOut += piece;
    i += step;
  }
  toOrig.push(text.length);
  return { lower: lowerOut, toOrig };
}

function findFirstMatchOffset(content: string, needles: readonly string[]): number {
  const { lower, toOrig } = buildCaseFoldIndex(content);
  let earliest = -1;
  for (const needle of needles) {
    if (!needle) continue;
    const idx = lower.indexOf(needle);
    if (idx < 0) continue;
    const orig = toOrig ? (toOrig[idx] ?? 0) : idx;
    if (earliest < 0 || orig < earliest) earliest = orig;
  }
  return earliest;
}

function findMatchRangesInSnippet(
  snippet: string,
  needles: readonly string[],
): SessionContentMatchRange[] {
  if (!snippet || !needles.length) return [];
  const { lower, toOrig } = buildCaseFoldIndex(snippet);
  const ranges: SessionContentMatchRange[] = [];
  for (const needle of needles) {
    if (!needle) continue;
    let from = 0;
    while (from <= lower.length - needle.length) {
      const idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      const origStart = toOrig ? (toOrig[idx] ?? 0) : idx;
      const origEnd = toOrig
        ? (toOrig[idx + needle.length] ?? snippet.length)
        : idx + needle.length;
      if (origEnd > origStart) {
        ranges.push({ start: origStart, end: origEnd });
      }
      from = idx + Math.max(1, needle.length);
    }
  }
  return mergeRanges(ranges);
}

/**
 * Produce a concise single-line context snippet (`<= 160` chars) with exact UTF-16
 * highlight ranges using pure `indexOf` on a bounded `±60` window (zero regex over 16KB).
 */
export function buildSnippetAndRanges(
  content: string,
  terms: readonly string[],
  maxChars = SESSION_SEARCH_SNIPPET_CHARS,
): { snippet: string; matchRanges: SessionContentMatchRange[] } {
  const budget = Math.min(SESSION_SEARCH_SNIPPET_CHARS, Math.max(16, Math.trunc(maxChars)));
  if (!content) return { snippet: '', matchRanges: [] };
  const needles = terms
    .map((term) => term.normalize('NFKC').toLowerCase())
    .filter((needle) => needle.length > 0);
  const firstOffset = findFirstMatchOffset(content, needles);
  if (firstOffset < 0) {
    const rawSlice = safeClipUtf16(content, budget + 32);
    const compact = collapseSliceWhitespace(rawSlice);
    const clipped = safeClipUtf16(compact, budget);
    return {
      snippet:
        clipped.length < compact.length || rawSlice.length < content.length
          ? clipped + '…'
          : clipped,
      matchRanges: [],
    };
  }

  let winStart = Math.max(0, firstOffset - SESSION_SEARCH_SNIPPET_LEAD_CHARS);
  let winEnd = Math.min(content.length, winStart + budget);
  if (winEnd - winStart < budget && winStart > 0) {
    winStart = Math.max(0, winEnd - budget);
  }
  if (winStart > 0 && isLowSurrogate(content.charCodeAt(winStart))) {
    winStart += 1;
  }
  if (
    winEnd > winStart &&
    winEnd < content.length &&
    isHighSurrogate(content.charCodeAt(winEnd - 1))
  ) {
    winEnd -= 1;
  }

  const hasPrefix = winStart > 0;
  const hasSuffix = winEnd < content.length;
  const bodyBudget = Math.max(1, budget - (hasPrefix ? 1 : 0) - (hasSuffix ? 1 : 0));
  const body = safeClipUtf16(collapseSliceWhitespace(content.slice(winStart, winEnd)), bodyBudget);
  const snippet = (hasPrefix ? '…' : '') + body + (hasSuffix ? '…' : '');
  return {
    snippet,
    matchRanges: findMatchRangesInSnippet(snippet, needles),
  };
}
