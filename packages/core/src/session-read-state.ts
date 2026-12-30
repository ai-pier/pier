import type { PierEvent, Session } from './index.ts';
import { compareIsoTimestamps } from './index.ts';

export const FORBIDDEN_READ_CURSOR_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isForbiddenReadCursorKey(key: string): boolean {
  return FORBIDDEN_READ_CURSOR_KEYS.has(key);
}

export function createSafeReadCursorMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

export function sanitizeReadCursorMap(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> {
  const safe = createSafeReadCursorMap();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return safe;
  for (const [id, value] of Object.entries(raw)) {
    if (isForbiddenReadCursorKey(id) || typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    safe[id] = trimmed;
  }
  return safe;
}

/**
 * Monotonically merge incoming read cursors into `base`, returning a new safe map
 * and a flag indicating whether any entry was newly inserted or advanced.
 */
export function mergeMonotonicReadCursorMaps(
  base: Readonly<Record<string, string>>,
  incoming: Readonly<Record<string, string>>,
): { cursors: Record<string, string>; changed: boolean } {
  const next = createSafeReadCursorMap();
  for (const [id, ts] of Object.entries(base)) {
    if (!isForbiddenReadCursorKey(id) && ts) next[id] = ts;
  }
  let changed = false;
  for (const [id, ts] of Object.entries(incoming)) {
    if (isForbiddenReadCursorKey(id) || typeof ts !== 'string') continue;
    const trimmed = ts.trim();
    if (!trimmed) continue;
    const prev = Object.hasOwn(next, id) ? next[id] : undefined;
    if (!prev || compareIsoTimestamps(trimmed, prev) > 0) {
      next[id] = trimmed;
      changed = true;
    }
  }
  return { cursors: next, changed };
}

/**
 * Resolve the server-authoritative readable reply watermark for a session.
 *
 * Strictly anchored to `lastCompletedAt` (never `updatedAt`, `recencyAt`, or client
 * `Date.now()`) so metadata edits and client clock skew cannot corrupt read progress.
 */
export function resolveReadableSessionWatermark(
  session: Pick<Session, 'lastCompletedAt'> | undefined,
): string | undefined {
  const raw = session?.lastCompletedAt;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

/**
 * Pick the maximum valid timestamp among server-originated readable reply watermarks
 * (for example `session.lastCompletedAt` and a plugin binding's `lastReplyAt`).
 * Never accepts client `Date.now()` or generic metadata timestamps.
 */
export function resolveMaxReadableWatermark(
  ...watermarks: ReadonlyArray<string | undefined>
): string | undefined {
  let best: string | undefined;
  for (const candidate of watermarks) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (!best || compareIsoTimestamps(trimmed, best) > 0) {
      best = trimmed;
    }
  }
  return best;
}

/**
 * Canonical unread predicate shared across Core, HUD, Matters, and World:
 * a session has unread output iff it has a readable completion watermark strictly newer
 * than the principal's persisted read cursor (an absent cursor means never read).
 */
export function isSessionUnreadByCursor(
  watermark: string | undefined,
  readAt: string | undefined,
): boolean {
  const readable = typeof watermark === 'string' ? watermark.trim() : '';
  if (!readable) return false;
  const cursor = typeof readAt === 'string' ? readAt.trim() : '';
  if (!cursor) return true;
  return compareIsoTimestamps(readable, cursor) > 0;
}

/** Convenience wrapper checking whether a session record is unread against a cursor map. */
export function isSessionRecordUnread(
  session: Pick<Session, 'id' | 'lastCompletedAt'>,
  readCursors: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!readCursors || isForbiddenReadCursorKey(session.id)) {
    return isSessionUnreadByCursor(session.lastCompletedAt, undefined);
  }
  const readAt = Object.hasOwn(readCursors, session.id) ? readCursors[session.id] : undefined;
  return isSessionUnreadByCursor(session.lastCompletedAt, readAt);
}

export interface AttentionDismissalsSnapshot {
  dismissals: Record<string, string>;
  revision: number;
}

export interface PrincipalStateSnapshot {
  principalId: string;
  readCursors: Record<string, string>;
  attentionDismissals: Record<string, string>;
  attentionRevision: number;
  serverNow: string;
}

export interface AttentionChangedEventPayload {
  principalId: string;
  revision: number;
  dismissals: Record<string, string>;
  sessionIds?: readonly string[];
  action?: 'dismiss' | 'restore';
}

export function extractReadCursorsFromEvent(event: PierEvent): Record<string, string> | undefined {
  if (event.type !== 'session.read_cursors.updated') return undefined;
  const raw =
    event.payload && typeof event.payload === 'object' ? event.payload.cursors : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const sanitized = sanitizeReadCursorMap(raw as Readonly<Record<string, unknown>>);
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export function extractAttentionChangedFromEvent(
  event: PierEvent,
): AttentionChangedEventPayload | undefined {
  if (event.type !== 'attention.changed') return undefined;
  const payload = event.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const principalId = typeof payload.principalId === 'string' ? payload.principalId.trim() : '';
  const revision =
    typeof payload.revision === 'number' &&
    Number.isSafeInteger(payload.revision) &&
    payload.revision >= 0
      ? payload.revision
      : undefined;
  const rawDismissals = payload.dismissals;
  if (
    !principalId ||
    revision === undefined ||
    !rawDismissals ||
    typeof rawDismissals !== 'object' ||
    Array.isArray(rawDismissals)
  ) {
    return undefined;
  }
  const dismissals = sanitizeReadCursorMap(rawDismissals as Readonly<Record<string, unknown>>);
  const sessionIds = Array.isArray(payload.sessionIds)
    ? payload.sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : undefined;
  const action =
    payload.action === 'dismiss' || payload.action === 'restore' ? payload.action : undefined;
  return {
    principalId,
    revision,
    dismissals,
    ...(sessionIds && sessionIds.length > 0 ? { sessionIds } : {}),
    ...(action ? { action } : {}),
  };
}
