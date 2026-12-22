import {
  clipExcerptBody,
  DEFAULT_MAX_EXCERPT_CHARS,
  formatForwardedExcerpt,
  formatQuotedExcerpt,
  normalizeLineEndings,
  sanitizeSourceTitle,
  stripInternalEnvelopes,
  toMarkdownBlockquote,
  type FormatForwardOptions,
  type FormatQuoteOptions,
  type MessageExcerpt,
} from './message-excerpt.ts';

function roleLabel(excerpt: MessageExcerpt, isEn: boolean): string {
  const base = excerpt.role === 'user' ? (isEn ? 'User' : '用户') : isEn ? 'Assistant' : '助手';
  if (!excerpt.isPartialSelection) return base;
  return isEn ? `${base} · Selection` : `${base} · 选区`;
}

function cleanExcerpts(
  excerpts: readonly MessageExcerpt[],
): Array<{ excerpt: MessageExcerpt; cleanText: string }> {
  const result: Array<{ excerpt: MessageExcerpt; cleanText: string }> = [];
  for (const excerpt of excerpts) {
    const cleanText = stripInternalEnvelopes(excerpt.text);
    if (!cleanText) continue;
    result.push({ excerpt, cleanText });
  }
  return result;
}

function joinCleanedSegments(
  items: readonly { excerpt: MessageExcerpt; cleanText: string }[],
  isEn: boolean,
): string {
  return items
    .map(({ excerpt, cleanText }) => `[${roleLabel(excerpt, isEn)}]\n${cleanText}`)
    .join('\n\n---\n\n');
}

/**
 * Format one or more timeline-ordered excerpts as a single clean Markdown blockquote
 * with safe total length clipping and a trailing blank line.
 */
export function formatMergedQuotedExcerpts(
  excerpts: readonly MessageExcerpt[],
  options: FormatQuoteOptions = {},
): string {
  const cleaned = cleanExcerpts(excerpts);
  if (!cleaned.length) return '';
  if (cleaned.length === 1) {
    return formatQuotedExcerpt(cleaned[0].excerpt, options);
  }
  const isEn = options.isEn === true;
  const maxChars = options.maxChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  const merged = joinCleanedSegments(cleaned, isEn);
  const clipped = clipExcerptBody(merged, maxChars, isEn);
  return `${toMarkdownBlockquote(clipped)}\n\n`;
}

/**
 * Format one or more timeline-ordered excerpts for cross-session forwarding,
 * preserving clear role attribution, safe total length bounds, and an optional note.
 */
export function formatMergedForwardedExcerpts(
  excerpts: readonly MessageExcerpt[],
  options: FormatForwardOptions = {},
): string {
  const cleaned = cleanExcerpts(excerpts);
  if (!cleaned.length) return '';
  if (cleaned.length === 1) {
    const single = cleaned[0].excerpt;
    if (!single.isPartialSelection) {
      return formatForwardedExcerpt(single, options);
    }
    const isEn = options.isEn === true;
    const maxChars = options.maxChars ?? DEFAULT_MAX_EXCERPT_CHARS;
    const clipped = clipExcerptBody(cleaned[0].cleanText, maxChars, isEn);
    const title = sanitizeSourceTitle(options.sourceTitle);
    const label = roleLabel(single, isEn);
    const header = title
      ? isEn
        ? `Forwarded from "${title}" (${label}):`
        : `转发自「${title}」（${label}）：`
      : isEn
        ? `Forwarded from ${label}:`
        : `转发自${label}：`;
    const block = `${header}\n${toMarkdownBlockquote(clipped)}`;
    const note = options.note ? normalizeLineEndings(options.note).trim() : '';
    return note ? `${block}\n\n${note}` : block;
  }

  const isEn = options.isEn === true;
  const maxChars = options.maxChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  const merged = joinCleanedSegments(cleaned, isEn);
  const clipped = clipExcerptBody(merged, maxChars, isEn);
  const title = sanitizeSourceTitle(options.sourceTitle);
  const count = cleaned.length;
  const header = title
    ? isEn
      ? `Forwarded from "${title}" (${count} messages):`
      : `转发自「${title}」（共 ${count} 条消息）：`
    : isEn
      ? `Forwarded (${count} messages):`
      : `合并转发（共 ${count} 条消息）：`;
  const block = `${header}\n${toMarkdownBlockquote(clipped)}`;
  const note = options.note ? normalizeLineEndings(options.note).trim() : '';
  return note ? `${block}\n\n${note}` : block;
}

/**
 * Format one or more selected excerpts for plain clipboard copy,
 * keeping single excerpts raw and adding role headers when merging multiple excerpts.
 */
export function formatMergedCopyText(
  excerpts: readonly MessageExcerpt[],
  options: { isEn?: boolean } = {},
): string {
  const cleaned = cleanExcerpts(excerpts);
  if (!cleaned.length) return '';
  if (cleaned.length === 1) return cleaned[0].cleanText;
  const isEn = options.isEn === true;
  return cleaned
    .map(({ excerpt, cleanText }) => `[${roleLabel(excerpt, isEn)}]\n${cleanText}`)
    .join('\n\n');
}
