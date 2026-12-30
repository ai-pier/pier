import {
  CAPABILITY_LIMITS,
  SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
  SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
  isSessionTopologyDelegationStatus,
  sanitizeCapabilityIdentifier,
  sanitizeCapabilityText,
  type SessionTopologyInfo,
  type SessionTopologyResponse,
} from '@ai-pier/core/plugin';
import type {
  PierEvent,
  PluginStateRecord,
  PluginStateWriteOptions,
  PrincipalStateSnapshot,
  QuotaOverviewResponse,
  SessionDailyActivityOptions,
  SessionDailyActivityResponse,
  SessionList,
} from '@ai-pier/core';

type RequestFn = <T>(path: string, init: RequestInit) => Promise<T>;

/** Server-side upper bound for one read-cursor request (mirrors the daemon route contract). */
export const HUD_READ_CURSOR_MAX_BATCH = 500;
/** Conservative UTF-8 / URL-encoded query byte budget (below Fastify's 16,384-byte limit). */
export const HUD_READ_CURSOR_QUERY_MAX_BYTES = 12_288;
/** UTF-8 byte ceiling for per-principal plugin KV state payloads (64 KiB). */
export const PLUGIN_STATE_MAX_BYTES = 65_536;

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FORBIDDEN_CURSOR_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isForbiddenCursorKey(key: string): boolean {
  return FORBIDDEN_CURSOR_KEYS.has(key);
}

export function createSafeCursorMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

export function createSafeTopologyMap(): Record<string, SessionTopologyInfo> {
  return Object.create(null) as Record<string, SessionTopologyInfo>;
}

export function sanitizeTopologyMap(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, SessionTopologyInfo> {
  const safe = createSafeTopologyMap();
  if (!raw || typeof raw !== 'object') return safe;
  for (const [id, value] of Object.entries(raw)) {
    if (isForbiddenCursorKey(id) || !value || typeof value !== 'object' || Array.isArray(value)) {
      continue;
    }
    const src = value as Record<string, unknown>;
    const info: SessionTopologyInfo = {};
    if (typeof src.groupId === 'string' && src.groupId.trim()) info.groupId = src.groupId.trim();
    if (typeof src.groupTitle === 'string' && src.groupTitle.trim()) {
      info.groupTitle = src.groupTitle.trim();
    }
    if (Array.isArray(src.ancestorGroupIds)) {
      const ancestors = src.ancestorGroupIds
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim());
      if (ancestors.length) info.ancestorGroupIds = ancestors;
    }
    if (src.role === 'lead' || src.role === 'managed_child' || src.role === 'member') {
      info.role = src.role;
    }
    if (typeof src.isManagedChild === 'boolean') info.isManagedChild = src.isManagedChild;
    if (typeof src.accentColor === 'string' && src.accentColor.trim()) {
      info.accentColor = src.accentColor.trim();
    }
    if (typeof src.badge === 'string' && src.badge.trim()) info.badge = src.badge.trim();
    const parentSessionId = sanitizeCapabilityIdentifier(
      src.parentSessionId,
      CAPABILITY_LIMITS.sessionIdMaxLength,
    );
    if (parentSessionId !== undefined) info.parentSessionId = parentSessionId;
    if (isSessionTopologyDelegationStatus(src.delegationStatus)) {
      info.delegationStatus = src.delegationStatus;
    }
    const goalSummary = sanitizeCapabilityText(
      src.goalSummary,
      SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
    );
    if (goalSummary !== undefined) info.goalSummary = goalSummary;
    const groupSummary = sanitizeCapabilityText(
      src.groupSummary,
      SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
    );
    if (groupSummary !== undefined) info.groupSummary = groupSummary;
    safe[id] = info;
  }
  return safe;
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
  /** Server-authoritative readable reply watermark seen by the client. */
  seenThrough?: string;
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

/** Session catalog + read cursor (+ optional topology) client consumed by the session HUD controller. */
export interface HudSessionClient extends HudReadCursorClient {
  list(options?: { signal?: AbortSignal }): Promise<SessionList>;
  readSessionTopology?(options?: {
    sessionIds?: readonly string[];
    signal?: AbortSignal;
  }): Promise<SessionTopologyResponse>;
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
      ...(options.seenThrough !== undefined && { seenThrough: options.seenThrough }),
    }),
  });
  return {
    cursors: sanitizeCursorMap(res?.cursors),
    updated: sanitizeCursorMap(res?.updated),
  };
}

export async function readPrincipalStateRequest(
  request: RequestFn,
  options: { signal?: AbortSignal } = {},
): Promise<PrincipalStateSnapshot> {
  const res = await request<PrincipalStateSnapshot>('/api/principal/state', {
    signal: options.signal,
  });
  return {
    principalId:
      typeof res?.principalId === 'string' && res.principalId ? res.principalId : 'admin',
    readCursors: sanitizeCursorMap(res?.readCursors),
    attentionDismissals: sanitizeCursorMap(res?.attentionDismissals),
    attentionRevision:
      typeof res?.attentionRevision === 'number' && Number.isSafeInteger(res.attentionRevision)
        ? res.attentionRevision
        : 0,
    serverNow: typeof res?.serverNow === 'string' ? res.serverNow : new Date().toISOString(),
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

function normalizeTopologyResponse(
  raw: Partial<SessionTopologyResponse> | undefined,
): SessionTopologyResponse {
  const items = sanitizeTopologyMap(raw?.items as Readonly<Record<string, unknown>> | undefined);
  const providerCount =
    typeof raw?.providerCount === 'number' &&
    Number.isFinite(raw.providerCount) &&
    raw.providerCount >= 0
      ? Math.trunc(raw.providerCount)
      : raw?.hasProvider
        ? 1
        : 0;
  const hasProvider = typeof raw?.hasProvider === 'boolean' ? raw.hasProvider : providerCount > 0;
  const available = typeof raw?.available === 'boolean' ? raw.available : hasProvider;
  const reason =
    raw?.reason === 'no_provider' || raw?.reason === 'empty'
      ? raw.reason
      : !hasProvider
        ? 'no_provider'
        : Object.keys(items).length === 0
          ? 'empty'
          : undefined;
  return {
    available,
    hasProvider,
    providerCount,
    ...(reason !== undefined && { reason }),
    items,
  };
}

export async function readSessionTopologyRequest(
  request: RequestFn,
  options: { sessionIds?: readonly string[]; signal?: AbortSignal } = {},
): Promise<SessionTopologyResponse> {
  if (options.sessionIds === undefined) {
    const res = await request<SessionTopologyResponse>('/api/sessions/topology', {
      signal: options.signal,
    });
    return normalizeTopologyResponse(res);
  }
  if (options.sessionIds.length === 0) {
    const res = await request<SessionTopologyResponse>('/api/sessions/topology?sessionIds=', {
      signal: options.signal,
    });
    return normalizeTopologyResponse(res);
  }
  assertSessionIds(options.sessionIds, false);
  const chunks = chunkSessionIdsForQuery(options.sessionIds);
  const merged = createSafeTopologyMap();
  let lastMeta: SessionTopologyResponse | undefined;
  for (const chunk of chunks) {
    const path = '/api/sessions/topology?' + new URLSearchParams({ sessionIds: chunk.join(',') });
    const res = await request<SessionTopologyResponse>(path, { signal: options.signal });
    const normalized = normalizeTopologyResponse(res);
    lastMeta = normalized;
    Object.assign(merged, normalized.items);
  }
  const hasProvider = lastMeta?.hasProvider ?? false;
  const available = lastMeta?.available ?? false;
  const providerCount = lastMeta?.providerCount ?? 0;
  const reason = !hasProvider
    ? 'no_provider'
    : Object.keys(merged).length === 0
      ? 'empty'
      : undefined;
  return {
    available,
    hasProvider,
    providerCount,
    ...(reason !== undefined && { reason }),
    items: merged,
  };
}

function assertPluginId(pluginId: string): string {
  const trimmed = typeof pluginId === 'string' ? pluginId.trim() : '';
  if (!trimmed || !PLUGIN_ID_PATTERN.test(trimmed)) {
    throw new Error('Invalid plugin ID');
  }
  return trimmed;
}

function assertSafeJsonObject(value: unknown, depth = 0): void {
  if (depth > 32) throw new Error('Plugin state nesting exceeds maximum depth');
  if (value === null || typeof value !== 'object') {
    if (depth === 0) throw new Error('Plugin state must be a plain JSON object');
    return;
  }
  if (Array.isArray(value)) {
    if (depth === 0) throw new Error('Plugin state must be a plain JSON object');
    for (const item of value) assertSafeJsonObject(item, depth + 1);
    return;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (isForbiddenCursorKey(key)) {
      throw new Error(`Forbidden key "${key}" in plugin state`);
    }
    assertSafeJsonObject((value as Record<string, unknown>)[key], depth + 1);
  }
}

export async function readPluginStateRequest<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  request: RequestFn,
  pluginId: string,
  options: { signal?: AbortSignal } = {},
): Promise<PluginStateRecord<T>> {
  const id = assertPluginId(pluginId);
  return request<PluginStateRecord<T>>(`/api/plugins/${encodeURIComponent(id)}/state`, {
    signal: options.signal,
  });
}

export async function writePluginStateRequest<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  request: RequestFn,
  pluginId: string,
  state: T,
  options: PluginStateWriteOptions = {},
): Promise<PluginStateRecord<T>> {
  const id = assertPluginId(pluginId);
  assertSafeJsonObject(state, 0);
  const serialized = JSON.stringify(state);
  if (serialized === undefined) {
    throw new Error('Plugin state must be JSON-serializable');
  }
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > PLUGIN_STATE_MAX_BYTES) {
    throw new Error(`Plugin state exceeds ${PLUGIN_STATE_MAX_BYTES} UTF-8 bytes`);
  }
  let path = `/api/plugins/${encodeURIComponent(id)}/state`;
  if (options.expectedRevision !== undefined) {
    if (!Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0) {
      throw new Error('expectedRevision must be a non-negative safe integer');
    }
    path += `?expectedRevision=${options.expectedRevision}`;
  }
  return request<PluginStateRecord<T>>(path, {
    signal: options.signal,
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: serialized,
  });
}

export function readSessionDailyActivityRequest(
  request: RequestFn,
  options: SessionDailyActivityOptions = {},
): Promise<SessionDailyActivityResponse> {
  const query = new URLSearchParams();
  if (options.days !== undefined) {
    if (!Number.isInteger(options.days) || options.days < 1 || options.days > 90) {
      throw new Error('days must be an integer between 1 and 90');
    }
    query.set('days', String(options.days));
  }
  if (options.tzOffsetMinutes !== undefined) {
    if (
      !Number.isInteger(options.tzOffsetMinutes) ||
      options.tzOffsetMinutes < -840 ||
      options.tzOffsetMinutes > 840
    ) {
      throw new Error('tzOffsetMinutes must be an integer between -840 and 840');
    }
    query.set('tzOffsetMinutes', String(options.tzOffsetMinutes));
  }
  const path = query.size
    ? `/api/sessions/activity-daily?${query}`
    : '/api/sessions/activity-daily';
  return request<SessionDailyActivityResponse>(path, { signal: options.signal });
}
