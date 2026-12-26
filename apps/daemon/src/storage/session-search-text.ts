import {
  parsePromptEnvelopes,
  type Detail,
  type Message,
  type SessionContentMatchRange,
} from '@ai-pier/core';

export const SESSION_SEARCH_MAX_MESSAGE_CHARS = 16_000;
export const SESSION_SEARCH_MAX_MESSAGES_PER_SESSION = 2_000;
export const SESSION_SEARCH_MAX_TERMS = 16;
export const SESSION_SEARCH_SNIPPET_CHARS = 160;
export const SESSION_SEARCH_SNIPPET_LEAD_CHARS = 44;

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
const PIER_ENVELOPE_BLOCK_RE =
  /<pier-(?:matter|[a-z0-9-]+-events)(?:\s[^>]*)?>[\s\S]*?<\/pier-(?:matter|[a-z0-9-]+-events)>/g;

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

function sanitizeMessageText(message: Message): string {
  let raw = message.text;
  if (!raw) return '';
  if (message.role === 'user') {
    raw = parsePromptEnvelopes(raw).text;
    raw = raw.replace(PIER_ENVELOPE_BLOCK_RE, ' ');
  }
  raw = raw
    .replace(DATA_URI_BASE64_RE, ' ')
    .replace(EMBEDDED_WIDGET_BLOCK_RE, ' ')
    .replace(LONG_FENCED_DIFF_RE, ' ')
    .replace(LONG_RAW_DIFF_RE, ' ');
  const normalized = raw
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  return safeClipUtf16(normalized, SESSION_SEARCH_MAX_MESSAGE_CHARS);
}

/**
 * Extract visible `user` and `assistant` prose messages eligible for full-text indexing.
 * Skips `system`, `tool`, reasoning/thinking, attachments, widgets, base64 blobs, and huge raw diffs.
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
  return rows.slice(-SESSION_SEARCH_MAX_MESSAGES_PER_SESSION);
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

function findMatchRangesInText(text: string, terms: readonly string[]): SessionContentMatchRange[] {
  if (!text || !terms.length) return [];
  const { lower, toOrig } = buildCaseFoldIndex(text);
  const ranges: SessionContentMatchRange[] = [];
  for (const rawTerm of terms) {
    const needle = rawTerm.normalize('NFKC').toLowerCase();
    if (!needle) continue;
    let from = 0;
    while (from <= lower.length - needle.length) {
      const idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      const origStart = toOrig ? (toOrig[idx] ?? 0) : idx;
      const origEnd = toOrig ? (toOrig[idx + needle.length] ?? text.length) : idx + needle.length;
      if (origEnd > origStart) {
        ranges.push({ start: origStart, end: origEnd });
      }
      from = idx + Math.max(1, needle.length);
    }
  }
  return mergeRanges(ranges);
}

/**
 * Produce a concise single-line context snippet with exact UTF-16 highlight ranges
 * so UI components can slice and render `<mark>` safely without HTML injection.
 */
export function buildSnippetAndRanges(
  content: string,
  terms: readonly string[],
  maxChars = SESSION_SEARCH_SNIPPET_CHARS,
): { snippet: string; matchRanges: SessionContentMatchRange[] } {
  const compact = content.replace(/\s+/g, ' ').trim();
  if (!compact) return { snippet: '', matchRanges: [] };
  const allRanges = findMatchRangesInText(compact, terms);
  if (!allRanges.length) {
    const clipped = safeClipUtf16(compact, maxChars);
    return {
      snippet: clipped.length < compact.length ? clipped + '…' : clipped,
      matchRanges: [],
    };
  }
  const first = allRanges[0]!;
  let winStart = Math.max(0, first.start - SESSION_SEARCH_SNIPPET_LEAD_CHARS);
  let winEnd = Math.min(compact.length, winStart + maxChars);
  if (winEnd - winStart < maxChars && winStart > 0) {
    winStart = Math.max(0, winEnd - maxChars);
  }
  if (winStart > 0 && isLowSurrogate(compact.charCodeAt(winStart))) {
    winStart += 1;
  }
  if (
    winEnd > winStart &&
    winEnd < compact.length &&
    isHighSurrogate(compact.charCodeAt(winEnd - 1))
  ) {
    winEnd -= 1;
  }
  const hasPrefix = winStart > 0;
  const hasSuffix = winEnd < compact.length;
  const body = compact.slice(winStart, winEnd);
  const snippet = (hasPrefix ? '…' : '') + body + (hasSuffix ? '…' : '');
  const prefixLen = hasPrefix ? 1 : 0;
  const rawSnippetRanges: SessionContentMatchRange[] = [];
  for (const range of allRanges) {
    if (range.end <= winStart || range.start >= winEnd) continue;
    const start = Math.max(winStart, range.start) - winStart + prefixLen;
    const end = Math.min(winEnd, range.end) - winStart + prefixLen;
    if (end > start) rawSnippetRanges.push({ start, end });
  }
  return {
    snippet,
    matchRanges: mergeRanges(rawSnippetRanges),
  };
}
