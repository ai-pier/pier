import type { PierEvent, QuotaOverviewResponse, SessionList } from '@ai-pier/core';

type RequestFn = <T>(path: string, init: RequestInit) => Promise<T>;

/** Server-side upper bound for one read-cursor request (mirrors the daemon route contract). */
export const HUD_READ_CURSOR_MAX_BATCH = 500;
/** Conservative UTF-8 / URL-encoded query byte budget (below Fastify's 16,384-byte limit). */
export const HUD_READ_CURSOR_QUERY_MAX_BYTES = 12_288;

const FORBIDDEN_CURSOR_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isForbiddenCursorKey(key: string): boolean {
  return FORBIDDEN_CURSOR_KEYS.has(key);
}

export function createSafeCursorMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

export function sanitizeCursorMap(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> {
  const safe = createSafeCursorMap();
  if (!raw || typeof raw !== 'object') return safe;
  for (const [id, ts] of Object.entries(raw)) {
    if (isForbiddenCursorKey(id) || typeof ts !== 'string' || !ts) continue;
    safe[id] = ts;
  }
  return safe;
}

export interface MarkSessionsReadResult {
  /** Authoritative monotonic cursors for the requested sessions after the write. */
  cursors: Record<string, string>;
  /** Cursors that actually advanced on the server. */
  updated: Record<string, string>;
}

export interface MarkSessionsReadOptions {
  /** Explicit ISO-8601 read watermark; the daemon stamps its own clock when omitted. */
  readAt?: string;
  signal?: AbortSignal;
}

/** Minimal read-cursor contract satisfied by `PierClient`. */
export interface HudReadCursorClient {
  readSessionReadCursors(options?: {
    sessionIds?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Record<string, string>>;
  markSessionsRead(
    sessionIds: readonly string[],
    options?: MarkSessionsReadOptions,
  ): Promise<MarkSessionsReadResult>;
}

/** Minimal quota overview contract satisfied by `PierClient`. */
export interface HudQuotaClient {
  readQuotaOverview(options?: {
    deviceId?: string;
    signal?: AbortSignal;
  }): Promise<QuotaOverviewResponse>;
}

export interface HudSubscribeOptions {
  onReady?: (cursor: number, reset: boolean) => void;
  onCatalog?: (revision: number) => void;
}

/** Any SSE source shaped like `PierClient.subscribe` or `SharedEventStream.subscribe`. */
export interface HudEventStreamSource {
  subscribe(onEvent: (event: PierEvent) => void, options?: HudSubscribeOptions): () => void;
}

/** Host-style listener registration such as a workspace view `ctx.onEvent`. */
export type HudOnEvent = (listener: (event: PierEvent) => void) => () => void;

/** Session catalog + read cursor client consumed by the session HUD controller. */
export interface HudSessionClient extends HudReadCursorClient {
  list(options?: { signal?: AbortSignal }): Promise<SessionList>;
  subscribe?: HudEventStreamSource['subscribe'];
}

function assertSessionIds(sessionIds: readonly string[], enforceBatchLimit = true): void {
  if (enforceBatchLimit && sessionIds.length > HUD_READ_CURSOR_MAX_BATCH) {
    throw new Error(`At most ${HUD_READ_CURSOR_MAX_BATCH} session IDs per read-cursor request`);
  }
  for (const id of sessionIds) {
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      id.length > 512 ||
      isForbiddenCursorKey(id.trim())
    ) {
      throw new Error('Invalid session ID');
    }
  }
}

function chunkSessionIdsForQuery(sessionIds: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const id of sessionIds) {
    const encodedBytes = encodeURIComponent(id).length;
    const separatorBytes = current.length > 0 ? 3 : 0; // `%2C`
    const wouldExceedBytes =
      current.length > 0 &&
      currentBytes + separatorBytes + encodedBytes > HUD_READ_CURSOR_QUERY_MAX_BYTES;
    const wouldExceedCount = current.length >= HUD_READ_CURSOR_MAX_BATCH;
    if (wouldExceedBytes || wouldExceedCount) {
      chunks.push(current);
      current = [id];
      currentBytes = encodedBytes;
    } else {
      current.push(id);
      currentBytes += separatorBytes + encodedBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export async function readSessionReadCursorsRequest(
  request: RequestFn,
  options: { sessionIds?: readonly string[]; signal?: AbortSignal } = {},
): Promise<Record<string, string>> {
  if (options.sessionIds === undefined) {
    const res = await request<{ cursors: Record<string, string> }>('/api/sessions/read-cursors', {
      signal: options.signal,
    });
    return sanitizeCursorMap(res?.cursors);
  }
  if (options.sessionIds.length === 0) return createSafeCursorMap();
  assertSessionIds(options.sessionIds, false);
  const chunks = chunkSessionIdsForQuery(options.sessionIds);
  const merged = createSafeCursorMap();
  for (const chunk of chunks) {
    const path =
      '/api/sessions/read-cursors?' + new URLSearchParams({ sessionIds: chunk.join(',') });
    const res = await request<{ cursors: Record<string, string> }>(path, {
      signal: options.signal,
    });
    Object.assign(merged, sanitizeCursorMap(res?.cursors));
  }
  return merged;
}

export async function markSessionsReadRequest(
  request: RequestFn,
  sessionIds: readonly string[],
  options: MarkSessionsReadOptions = {},
): Promise<MarkSessionsReadResult> {
  if (!sessionIds.length) throw new Error('Expected at least one session ID');
  assertSessionIds(sessionIds);
  const res = await request<MarkSessionsReadResult>('/api/sessions/read-cursors', {
    signal: options.signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionIds,
      ...(options.readAt !== undefined && { readAt: options.readAt }),
    }),
  });
  return {
    cursors: sanitizeCursorMap(res?.cursors),
    updated: sanitizeCursorMap(res?.updated),
  };
}

export function readQuotaOverviewRequest(
  request: RequestFn,
  options: { deviceId?: string; signal?: AbortSignal } = {},
): Promise<QuotaOverviewResponse> {
  const deviceId = options.deviceId?.trim();
  const path = deviceId
    ? '/api/quota/overview?' + new URLSearchParams({ deviceId })
    : '/api/quota/overview';
  return request<QuotaOverviewResponse>(path, { signal: options.signal });
}
