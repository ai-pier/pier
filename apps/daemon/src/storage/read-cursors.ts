import { PierError, compareIsoTimestamps } from '@ai-pier/core';

export const READ_CURSOR_DEFAULT_PRINCIPAL = 'admin';
export const READ_CURSOR_MAX_BATCH = 500;
export const READ_CURSOR_MAX_SESSION_ID_LENGTH = 512;
export const READ_CURSOR_MAX_PRINCIPAL_LENGTH = 256;
export const READ_CURSOR_MAX_TIMESTAMP_LENGTH = 64;
/**
 * Maximum allowed forward clock skew above server wall clock (0ms).
 * Future timestamps from skewed client clocks are clamped to server `nowMs`
 * so a fast device clock can never swallow future replies.
 */
export const READ_CURSOR_MAX_FUTURE_SKEW_MS = 0;

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const FORBIDDEN_READ_CURSOR_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isForbiddenReadCursorKey(key: string): boolean {
  return FORBIDDEN_READ_CURSOR_KEYS.has(key);
}

export function createSafeCursorMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

export interface ReadCursorWriteResult {
  /** Latest persisted read timestamps for all requested session IDs. */
  cursors: Record<string, string>;
  /** Subset of session IDs whose persisted read timestamp was newly inserted or advanced. */
  changed: Record<string, string>;
}

export interface SessionReadCursorStore {
  get(principalId: string, sessionIds?: readonly string[]): Promise<Record<string, string>>;
  markRead(
    principalId: string,
    updates: Readonly<Record<string, string>>,
  ): Promise<ReadCursorWriteResult>;
}

export function normalizeReadCursorPrincipal(principalId?: string): string {
  if (principalId === undefined) return READ_CURSOR_DEFAULT_PRINCIPAL;
  const trimmed = principalId.trim();
  if (!trimmed) return READ_CURSOR_DEFAULT_PRINCIPAL;
  if (trimmed.length > READ_CURSOR_MAX_PRINCIPAL_LENGTH) {
    throw new PierError('invalid_request', 'principalId 长度超出限制。', 400);
  }
  return trimmed;
}

export function normalizeReadCursorSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > READ_CURSOR_MAX_SESSION_ID_LENGTH ||
    FORBIDDEN_READ_CURSOR_KEYS.has(trimmed)
  ) {
    throw new PierError('invalid_request', 'sessionId 格式无效或长度超出限制。', 400);
  }
  return trimmed;
}

export function normalizeReadCursorTimestamp(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > READ_CURSOR_MAX_TIMESTAMP_LENGTH ||
    !ISO_TIMESTAMP_PATTERN.test(trimmed)
  ) {
    throw new PierError('invalid_request', 'readAt 必须为合法的 ISO-8601 时间戳。', 400);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new PierError('invalid_request', 'readAt 必须为合法的 ISO-8601 时间戳。', 400);
  }
  return new Date(parsed).toISOString();
}

/**
 * Normalize an ISO-8601 read cursor timestamp and clamp it to at most
 * `nowMs + READ_CURSOR_MAX_FUTURE_SKEW_MS` so slight cross-device clock skew
 * is preserved while far-future timestamps cannot permanently poison cursors.
 */
export function clampReadCursorTimestamp(raw: string, nowMs = Date.now()): string {
  const normalized = normalizeReadCursorTimestamp(raw);
  const maxMs = nowMs + READ_CURSOR_MAX_FUTURE_SKEW_MS;
  const parsedMs = Date.parse(normalized);
  if (parsedMs > maxMs) {
    return new Date(maxMs).toISOString();
  }
  return normalized;
}

export function normalizeReadCursorSessionIds(
  sessionIds?: readonly string[],
): string[] | undefined {
  if (sessionIds === undefined) return undefined;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of sessionIds) {
    const id = normalizeReadCursorSessionId(raw);
    if (seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
    if (normalized.length > READ_CURSOR_MAX_BATCH) {
      throw new PierError(
        'invalid_request',
        `单次最多操作 ${READ_CURSOR_MAX_BATCH} 个会话的已读游标。`,
        400,
      );
    }
  }
  return normalized;
}

export function normalizeReadCursorUpdates(
  updates: Readonly<Record<string, string>>,
): Array<{ sessionId: string; readAt: string }> {
  const deduped = new Map<string, string>();
  for (const [rawId, rawAt] of Object.entries(updates)) {
    const sessionId = normalizeReadCursorSessionId(rawId);
    const readAt = normalizeReadCursorTimestamp(rawAt);
    const prev = deduped.get(sessionId);
    if (!prev || compareIsoTimestamps(readAt, prev) > 0) {
      deduped.set(sessionId, readAt);
    }
    if (deduped.size > READ_CURSOR_MAX_BATCH) {
      throw new PierError(
        'invalid_request',
        `单次最多更新 ${READ_CURSOR_MAX_BATCH} 个会话的已读游标。`,
        400,
      );
    }
  }
  return [...deduped.entries()].map(([sessionId, readAt]) => ({ sessionId, readAt }));
}
