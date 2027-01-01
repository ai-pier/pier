import { sanitizeDefaultSessionTitle } from '@ai-pier/core';

/**
 * Strip inline Markdown syntax that native session titles may contain (bold
 * markers, backticks, links/images) while preserving the human-readable text.
 * Session titles are rendered as plain text in escalation chips; raw `**` and
 * backticks otherwise leak into the UI.
 */
export function stripMarkdownInline(raw: string): string {
  return stripInlineSyntax(raw).replace(/\s+/g, ' ').trim();
}

/**
 * Same inline-syntax rules as {@link stripMarkdownInline}, but keeps line
 * breaks so multi-line escalation reasons still render as paragraphs (the
 * reason block uses `white-space: pre-wrap`). Horizontal whitespace inside a
 * line is collapsed and runs of blank lines are reduced to one.
 */
export function stripMarkdownMultiline(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) =>
      stripInlineSyntax(line)
        .replace(/[^\S\n]+/g, ' ')
        .trim(),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Plain-text body of an escalation card: the escalation reason, falling back
 * to the delegation's last summary, both cleaned of inline Markdown. Returns
 * an empty string when neither source has visible text.
 */
export function escalationReasonText(
  reason: string | null | undefined,
  lastSummary: string | null | undefined,
): string {
  return stripMarkdownMultiline(reason ?? '') || stripMarkdownMultiline(lastSummary ?? '');
}

function stripInlineSyntax(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`{1,3}([^`]+?)`{1,3}/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?]|$)/g, '$1$2')
    .replace(/\*\*|__|`{1,3}/g, '');
}

export function cleanSessionTitle(raw: string | null | undefined, fallback: string): string {
  const sanitized = raw ? sanitizeDefaultSessionTitle(raw) : '';
  const cleaned = stripMarkdownInline(sanitized);
  return cleaned || fallback;
}

export function isLongEscalationReason(text: string): boolean {
  return text.length > 140 || (text.match(/\r?\n/g)?.length ?? 0) >= 2;
}
