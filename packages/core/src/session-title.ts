import { parseSystemEnvelopes } from './system-envelope.ts';

const REDIRECT_NOTICE_RE = /^\[自动转投：[^\r\n]+\]\s*/;
const CLOSED_PIER_ENVELOPE_RE = /<pier-([a-z0-9-]+)(?:\s+[^>\r\n]*)?>[\s\S]*?<\/pier-\1>/gi;
const UNCLOSED_PIER_ENVELOPE_RE = /<pier-[a-z0-9-]+(?:\s+[^>\r\n]*)?>[\s\S]*$/i;
const PIER_TAG_HINT_RE = /<pier-[a-z0-9-]/i;

/**
 * Strip all Pier `<pier-*>` system/protocol envelopes (both well-formed blocks and
 * trailing native-truncated unclosed blocks) from raw text and return the remaining
 * human/task content. Pure and plugin-agnostic.
 */
export function stripPierEnvelopes(raw: string): string {
  if (!raw) return '';
  if (!PIER_TAG_HINT_RE.test(raw) && !REDIRECT_NOTICE_RE.test(raw)) return raw;
  let text = raw.replace(REDIRECT_NOTICE_RE, '');
  let prev: string;
  do {
    prev = text;
    text = text.replace(CLOSED_PIER_ENVELOPE_RE, '\n');
  } while (text !== prev);
  text = text.replace(UNCLOSED_PIER_ENVELOPE_RE, '');
  return text.trim();
}

/**
 * Extract the first meaningful non-empty user/task line after stripping all Pier
 * `<pier-*>` system envelopes (`<pier-matter-context>`, `<pier-matter>`,
 * `<pier-matter-events>`, `<pier-route>`, `<pier-peer-message>`, `<pier-mentions>`,
 * `<pier-intake>`, etc.). Returns an empty string when the input contains only
 * system envelopes with no human instruction body.
 */
export function extractSessionTitleFromPrompt(raw: string, maxChars?: number): string {
  const stripped = stripPierEnvelopes(raw);
  const firstLine =
    stripped
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .find(Boolean) ?? '';
  if (!firstLine) return '';
  if (maxChars === undefined || firstLine.length <= maxChars) return firstLine;
  return (
    firstLine
      .slice(0, Math.max(1, maxChars - 1))
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd() + '…'
  );
}

/**
 * Single-source sanitizer for runtime-derived default session titles.
 * - Zero-allocation fast path when `rawTitle` contains no `<pier-*>` tags.
 * - Otherwise strips all Pier system envelopes and picks the first real task line.
 * - When a runtime title consisted solely of a system envelope (for example a standalone
 *   callback/handover envelope), falls back to the structured envelope summary title
 *   when available, never leaking raw `<pier-*>` XML tags into default session titles.
 */
export function sanitizeDefaultSessionTitle(rawTitle: string): string {
  if (!rawTitle) return rawTitle;
  if (!PIER_TAG_HINT_RE.test(rawTitle) && !REDIRECT_NOTICE_RE.test(rawTitle)) {
    return rawTitle;
  }
  const clean = extractSessionTitleFromPrompt(rawTitle);
  if (clean) return clean;
  const parsed = parseSystemEnvelopes(rawTitle);
  const envTitle = parsed.envelopes[0]?.title?.trim();
  if (envTitle && !PIER_TAG_HINT_RE.test(envTitle)) return envTitle;
  return '';
}
