/**
 * Strip inline Markdown syntax that native session titles may contain (bold
 * markers, backticks, links/images) while preserving the human-readable text.
 * Session titles are rendered as plain text in escalation chips; raw `**` and
 * backticks otherwise leak into the UI.
 */
export function stripMarkdownInline(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`{1,3}([^`]+?)`{1,3}/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?]|$)/g, '$1$2')
    .replace(/\*\*|__|`{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanSessionTitle(raw: string | null | undefined, fallback: string): string {
  const cleaned = stripMarkdownInline(raw ?? '');
  return cleaned || fallback;
}

export function isLongEscalationReason(text: string): boolean {
  return text.length > 140 || (text.match(/\r?\n/g)?.length ?? 0) >= 2;
}
