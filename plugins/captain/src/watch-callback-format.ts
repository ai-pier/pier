import { parseSystemEnvelopes } from '@ai-pier/core';
import type { CaptainWatchScopeKind } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';

export const CAPTAIN_WATCH_EVENTS_OPEN_TAG = '<pier-captain-watch-events>';
export const CAPTAIN_WATCH_EVENTS_CLOSE_TAG = '</pier-captain-watch-events>';
export const MAX_WATCH_EVENT_LINE_CHARS = 220;
export const MAX_WATCH_EVENT_PREVIEW_CHARS = 100;
export const MAX_WATCH_EVENT_TITLE_CHARS = 36;

export interface CaptainWatchEventItem {
  scopeKind: CaptainWatchScopeKind;
  sessionId: string;
  title?: string;
  matterId?: string;
  routeId?: string;
  outcome: 'completed' | 'failed';
  merged?: number;
  preview?: string;
}

export interface ParsedCaptainWatchEventItem {
  scopeKind?: CaptainWatchScopeKind;
  outcome?: 'completed' | 'failed';
  sessionId?: string;
  title?: string;
  matterId?: string;
  routeId?: string;
  merged?: number;
  preview?: string;
}

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]+/g;

function clampChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return text.slice(0, 1);
  return text.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function sanitizeIdField(raw: string | undefined, maxChars: number): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/[|<>\s]+/g, '')
    .trim();
  return clampChars(cleaned, maxChars);
}

function extractFirstMeaningfulLine(raw: string | undefined): string {
  if (!raw) return '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(CONTROL_CHARS_RE, ' ').trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function sanitizeInlineValue(raw: string | undefined, maxChars: number): string {
  if (!raw || maxChars <= 0) return '';
  const firstLine = extractFirstMeaningfulLine(raw);
  if (!firstLine) return '';
  const safe = sanitizeProjectionText(firstLine, maxChars * 2, '');
  if (!safe) return '';
  const cleaned = safe
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '／')
    .replace(/</g, '')
    .replace(/>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clampChars(cleaned, maxChars);
}

/**
 * Formats a single pull-first `<pier-captain-watch-events>` entry strictly bounded to
 * `<= 220` characters (including all fields and dynamically budgeted `preview <= 100` chars).
 * Never inlines long transcript bodies or credentials.
 */
export function formatCaptainWatchEventLine(item: CaptainWatchEventItem): string {
  const scopeKind: CaptainWatchScopeKind =
    item.scopeKind === 'matter_lead' ? 'matter_lead' : 'standalone';
  const outcome: 'completed' | 'failed' = item.outcome === 'failed' ? 'failed' : 'completed';
  const sessionId = sanitizeIdField(item.sessionId, 72);
  const matterId = item.matterId ? sanitizeIdField(item.matterId, 48) : '';
  const routeId = item.routeId ? sanitizeIdField(item.routeId, 48) : '';
  const merged =
    typeof item.merged === 'number' && Number.isFinite(item.merged) && item.merged > 1
      ? Math.floor(item.merged)
      : undefined;

  const coreSegments = [
    `- scopeKind=${scopeKind}`,
    `outcome=${outcome}`,
    `sessionId=${sessionId}`,
    ...(matterId ? [`matterId=${matterId}`] : []),
    ...(routeId ? [`routeId=${routeId}`] : []),
    ...(merged ? [`merged=${merged}`] : []),
  ];

  const baseLength = coreSegments.join(' | ').length;
  const remainingTotal = MAX_WATCH_EVENT_LINE_CHARS - baseLength;

  const titleKey = ' | title=';
  const previewKey = ' | preview=';
  const rawTitle = sanitizeInlineValue(item.title, MAX_WATCH_EVENT_TITLE_CHARS);
  const rawPreview = sanitizeInlineValue(item.preview, MAX_WATCH_EVENT_PREVIEW_CHARS);

  let title = '';
  let preview = '';

  if (remainingTotal > 0) {
    if (rawTitle) {
      const reserveForPreview = rawPreview ? previewKey.length + 10 : 0;
      const maxTitleBudget = Math.min(
        MAX_WATCH_EVENT_TITLE_CHARS,
        Math.max(0, remainingTotal - titleKey.length - reserveForPreview),
      );
      if (maxTitleBudget >= 4) {
        title = clampChars(rawTitle, maxTitleBudget);
      } else if (remainingTotal > titleKey.length + 3) {
        title = clampChars(
          rawTitle,
          Math.min(MAX_WATCH_EVENT_TITLE_CHARS, remainingTotal - titleKey.length),
        );
      }
    }

    const usedByTitle = title ? titleKey.length + title.length : 0;
    const remainingAfterTitle = remainingTotal - usedByTitle;
    if (rawPreview && remainingAfterTitle > previewKey.length + 3) {
      const previewBudget = Math.min(
        MAX_WATCH_EVENT_PREVIEW_CHARS,
        remainingAfterTitle - previewKey.length,
      );
      if (previewBudget >= 4) {
        preview = clampChars(rawPreview, previewBudget);
      }
    }
  }

  const finalSegments = [
    ...coreSegments.slice(0, 3),
    ...(title ? [`title=${title}`] : []),
    ...coreSegments.slice(3),
    ...(preview ? [`preview=${preview}`] : []),
  ];
  const line = finalSegments.join(' | ');
  return line.length <= MAX_WATCH_EVENT_LINE_CHARS
    ? line
    : clampChars(line, MAX_WATCH_EVENT_LINE_CHARS);
}

/**
 * Formats one or more first-level session completion/failure notifications into a single
 * batched `<pier-captain-watch-events>` envelope recognized by `parseSystemEnvelopes` and
 * `isSyntheticUserEnvelopeMessage`.
 */
export function formatCaptainWatchEventsEnvelope(
  input: CaptainWatchEventItem | readonly CaptainWatchEventItem[],
): string {
  const items = Array.isArray(input) ? input : [input];
  const lines = items.map((item) => formatCaptainWatchEventLine(item));
  return `${CAPTAIN_WATCH_EVENTS_OPEN_TAG}\n${lines.join('\n')}\n${CAPTAIN_WATCH_EVENTS_CLOSE_TAG}`;
}

export function isCaptainWatchEventsEnvelope(rawText: string | undefined): boolean {
  if (!rawText) return false;
  const parsed = parseSystemEnvelopes(rawText);
  return parsed.envelopes.some((env) => env.tagName === 'pier-captain-watch-events');
}

export function parseCaptainWatchEventsEnvelope(rawText: string): {
  isWatchEvents: boolean;
  items: ParsedCaptainWatchEventItem[];
} {
  const parsed = parseSystemEnvelopes(rawText);
  const env = parsed.envelopes.find((e) => e.tagName === 'pier-captain-watch-events');
  if (!env) {
    return { isWatchEvents: false, items: [] };
  }
  const items: ParsedCaptainWatchEventItem[] = env.items.map((item) => {
    const f = item.rawFields;
    const mergedRaw = f.merged ? Number(f.merged) : undefined;
    return {
      ...(f.scopeKind && {
        scopeKind: f.scopeKind === 'matter_lead' ? 'matter_lead' : 'standalone',
      }),
      ...(f.outcome && { outcome: f.outcome === 'failed' ? 'failed' : 'completed' }),
      ...(f.sessionId && { sessionId: f.sessionId }),
      ...(f.title && { title: f.title }),
      ...(f.matterId && { matterId: f.matterId }),
      ...(f.routeId && { routeId: f.routeId }),
      ...(mergedRaw !== undefined && Number.isFinite(mergedRaw) && { merged: mergedRaw }),
      ...(f.preview && { preview: f.preview }),
    };
  });
  return { isWatchEvents: true, items };
}
