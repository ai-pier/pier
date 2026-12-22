import { parsePromptEnvelopes, type Message } from '@ai-pier/core';
import type { BubblePresentation } from '@ai-pier/core/plugin';
import { cardReply } from './rich-content/action.ts';

export interface MessageExcerpt {
  sessionId: string;
  messageIds: readonly string[];
  role: 'user' | 'assistant';
  text: string;
  at?: string;
  isPartialSelection?: boolean;
}

export interface FormatQuoteOptions {
  isEn?: boolean;
  maxChars?: number;
}

export interface FormatForwardOptions {
  sourceTitle?: string;
  note?: string;
  isEn?: boolean;
  maxChars?: number;
}

export type CopyExcerptResult = { ok: true } | { ok: false; error: string };

/** Safe default upper bound so forwarded excerpts never blow past draft/send limits. */
export const DEFAULT_MAX_EXCERPT_CHARS = 12_000;

const LEGACY_SESSION_MENTIONS_BLOCK =
  /\n*<pier-session-mentions>[\s\S]*?<\/pier-session-mentions>\s*$/g;
const STANDALONE_MENTION_ENVELOPE = /\n*<pier-mentions>[\s\S]*?<\/pier-mentions>\s*$/g;
const LEADING_PEER_ENVELOPE = /^<pier-peer-message\b[^>]*>[\s\S]*?<\/pier-peer-message>\s*/;

export function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

export function stripInternalEnvelopes(raw: string): string {
  const normalized = normalizeLineEndings(raw);
  const parsed = parsePromptEnvelopes(normalized);
  return parsed.text
    .replace(LEADING_PEER_ENVELOPE, '')
    .replace(LEGACY_SESSION_MENTIONS_BLOCK, '')
    .replace(STANDALONE_MENTION_ENVELOPE, '')
    .trim();
}

export function clipExcerptBody(text: string, maxChars: number, isEn: boolean): string {
  const limit = Math.max(64, Math.floor(maxChars));
  if (text.length <= limit) return text;
  const suffix = isEn ? '\n… (truncated)' : '\n…（已截断）';
  const keep = Math.max(1, limit - suffix.length);
  return text.slice(0, keep).trimEnd() + suffix;
}

export function toMarkdownBlockquote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

export function sanitizeSourceTitle(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function extractSingleUserMessageText(
  rawText: string,
  transform?: (text: string) => BubblePresentation,
): string {
  const card = cardReply(rawText);
  const base = card?.text ?? rawText;
  const outer = transform ? transform(base).text : base;
  const unwrapped = stripInternalEnvelopes(outer);
  if (!transform || unwrapped === outer.trim()) return unwrapped;
  return stripInternalEnvelopes(transform(unwrapped).text);
}

/**
 * Extract clean human-visible text from a grouped user prompt turn,
 * stripping internal prompt/mention envelopes per message before joining.
 */
export function extractUserExcerptText(
  messages: readonly Message[],
  transform?: (text: string) => BubblePresentation,
): string {
  const parts = messages
    .filter((m) => !m.presentation)
    .map((m) => extractSingleUserMessageText(m.text, transform))
    .filter(Boolean);
  if (!parts.length) return '';
  return stripInternalEnvelopes(parts.join('\n'));
}

/**
 * Extract clean visible prose from a final assistant reply message.
 * Structured presentation blocks (cards, visualizations, notices, tools) return empty.
 */
export function extractAssistantExcerptText(message: Message): string {
  if (message.presentation) return '';
  return stripInternalEnvelopes(message.text);
}

export function buildUserMessageExcerpt(
  sessionId: string,
  messages: readonly Message[],
  transform?: (text: string) => BubblePresentation,
): MessageExcerpt | null {
  if (!messages.length) return null;
  const text = extractUserExcerptText(messages, transform);
  if (!text) return null;
  const messageIds = messages.map((m) => m.id).filter(Boolean);
  if (!messageIds.length) return null;
  return {
    sessionId,
    messageIds,
    role: 'user',
    text,
    ...(messages[0]?.at ? { at: messages[0].at } : {}),
  };
}

export function buildAssistantMessageExcerpt(
  sessionId: string,
  message: Message,
): MessageExcerpt | null {
  if (message.role !== 'assistant' || message.presentation) return null;
  const text = extractAssistantExcerptText(message);
  if (!text) return null;
  return {
    sessionId,
    messageIds: [message.id],
    role: 'assistant',
    text,
    ...(message.at ? { at: message.at } : {}),
  };
}

/**
 * Format an excerpt as a clean Markdown blockquote with a trailing blank line,
 * ready to append into the current composer without auto-sending.
 */
export function formatQuotedExcerpt(
  excerpt: MessageExcerpt,
  options: FormatQuoteOptions = {},
): string {
  const isEn = options.isEn === true;
  const maxChars = options.maxChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  const clean = stripInternalEnvelopes(excerpt.text);
  if (!clean) return '';
  const clipped = clipExcerptBody(clean, maxChars, isEn);
  return `${toMarkdownBlockquote(clipped)}\n\n`;
}

/**
 * Format an excerpt for cross-session forwarding with clear source attribution,
 * role label, safe length clipping, and an optional user note.
 */
export function formatForwardedExcerpt(
  excerpt: MessageExcerpt,
  options: FormatForwardOptions = {},
): string {
  const isEn = options.isEn === true;
  const maxChars = options.maxChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  const clean = stripInternalEnvelopes(excerpt.text);
  if (!clean) return '';
  const clipped = clipExcerptBody(clean, maxChars, isEn);
  const title = sanitizeSourceTitle(options.sourceTitle);
  const roleLabel =
    excerpt.role === 'user' ? (isEn ? 'User' : '用户') : isEn ? 'Assistant' : '助手';
  const header = title
    ? isEn
      ? `Forwarded from "${title}" (${roleLabel}):`
      : `转发自「${title}」（${roleLabel}）：`
    : isEn
      ? `Forwarded from ${roleLabel}:`
      : `转发自${roleLabel}：`;
  const block = `${header}\n${toMarkdownBlockquote(clipped)}`;
  const note = options.note ? normalizeLineEndings(options.note).trim() : '';
  return note ? `${block}\n\n${note}` : block;
}

/**
 * Copy excerpt text using the Clipboard API and return an explicit status object
 * so callers can surface visible confirmation or failure without silent swallowing.
 */
export async function copyExcerptText(text: string): Promise<CopyExcerptResult> {
  if (!text) {
    return { ok: false, error: 'Nothing to copy' };
  }
  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard ||
    typeof navigator.clipboard.writeText !== 'function'
  ) {
    return { ok: false, error: 'Clipboard API unavailable' };
  }
  try {
    await navigator.clipboard.writeText(text);
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : String(err);
    return { ok: false, error: message || 'Clipboard write failed' };
  }
}
