import type { PierEvent, QuotaOverviewResponse, SessionList } from '@ai-pier/core';

type RequestFn = <T>(path: string, init: RequestInit) => Promise<T>;

/** Server-side upper bound for one read-cursor request (mirrors the daemon route contract). */
export const HUD_READ_CURSOR_MAX_BATCH = 500;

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

function assertSessionIds(sessionIds: readonly string[]): void {
  if (sessionIds.length > HUD_READ_CURSOR_MAX_BATCH) {
    throw new Error(`At most ${HUD_READ_CURSOR_MAX_BATCH} session IDs per read-cursor request`);
  }
  for (const id of sessionIds) {
    if (typeof id !== 'string' || !id.trim() || id.length > 512) {
      throw new Error('Invalid session ID');
    }
  }
}

export async function readSessionReadCursorsRequest(
  request: RequestFn,
  options: { sessionIds?: readonly string[]; signal?: AbortSignal } = {},
): Promise<Record<string, string>> {
  let path = '/api/sessions/read-cursors';
  if (options.sessionIds !== undefined) {
    assertSessionIds(options.sessionIds);
    path += '?' + new URLSearchParams({ sessionIds: options.sessionIds.join(',') });
  }
  const res = await request<{ cursors: Record<string, string> }>(path, { signal: options.signal });
  return res.cursors;
}

export function markSessionsReadRequest(
  request: RequestFn,
  sessionIds: readonly string[],
  options: MarkSessionsReadOptions = {},
): Promise<MarkSessionsReadResult> {
  if (!sessionIds.length) throw new Error('Expected at least one session ID');
  assertSessionIds(sessionIds);
  return request<MarkSessionsReadResult>('/api/sessions/read-cursors', {
    signal: options.signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionIds,
      ...(options.readAt !== undefined && { readAt: options.readAt }),
    }),
  });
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
