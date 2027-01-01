import type { QueryClient } from '@tanstack/query-core';
import type { PierObservation, SessionHistoryRequest, ToolBodyRef } from '@ai-pier/core';

export function pierQueryKeys(scope: string) {
  if (!scope.trim()) throw new TypeError('A pier cache scope is required');
  const root = ['pier', scope] as const;
  const sessions = [...root, 'session'] as const;
  const session = (id: string) => [...sessions, id] as const;
  const conversations = (id: string) => [...session(id), 'conversation'] as const;
  return {
    root,
    sessions,
    session,
    catalog: [...root, 'catalog'] as const,
    detail: (id: string, recentTurns?: number, toolBodies?: 'on-demand') => {
      const key = [...session(id), 'detail'] as const;
      if (toolBodies) return [...key, recentTurns ?? null, toolBodies] as const;
      return recentTurns === undefined ? key : ([...key, recentTurns] as const);
    },
    history: (id: string, { before, aroundTurn, turns, toolBodies }: SessionHistoryRequest) =>
      [...session(id), 'history', turns, before ?? null, aroundTurn ?? null, toolBodies] as const,
    prompts: (id: string) => [...session(id), 'prompts'] as const,
    toolBody: (id: string, { turnId, itemId, revision }: ToolBodyRef) =>
      [...session(id), 'tool-body', turnId, itemId, revision] as const,
    live: (id: string) => [...session(id), 'live'] as const,
    operation: (id: string, requestId: string) => [...session(id), 'operation', requestId] as const,
    conversations,
    conversation: (id: string, turns: number) => [...conversations(id), turns] as const,
  };
}

export function containsInput(snapshot: unknown, turnId: string, inputId: string) {
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    !('messages' in snapshot) ||
    !Array.isArray(snapshot.messages)
  )
    return false;
  return snapshot.messages.some(
    (message: unknown) =>
      message !== null &&
      typeof message === 'object' &&
      'role' in message &&
      message.role === 'user' &&
      'turnId' in message &&
      message.turnId === turnId &&
      'sourceMessageId' in message &&
      message.sourceMessageId === inputId,
  );
}

export function httpStatus(error: unknown) {
  return error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
    ? error.status
    : undefined;
}

export function isPierAccessDenied(error: unknown) {
  const status = httpStatus(error);
  return status === 401 || status === 403 || status === 404;
}

/** Hide a previously cached snapshot after the source denies access to it. */
export function visiblePierData<T>(data: T | undefined, error: unknown): T | undefined {
  return isPierAccessDenied(error) ? undefined : data;
}
const COALESCABLE_DETAIL_EVENT_TYPES = new Set<string>([
  'transcript.changed',
  'message.updated',
  'message.added',
  'tool.started',
  'tool.updated',
  'tool.completed',
  'session.updated',
]);

export function isCoalescableDetailEvent(event: PierObservation): boolean {
  return COALESCABLE_DETAIL_EVENT_TYPES.has(event.type);
}

function extractCatalogDeviceStates(catalog: unknown): Map<string, string> | undefined {
  if (!catalog || typeof catalog !== 'object' || !('sessions' in catalog)) return undefined;
  const sessions = (catalog as { sessions?: unknown }).sessions;
  if (!Array.isArray(sessions)) return undefined;
  const out = new Map<string, string>();
  for (const item of sessions) {
    if (!item || typeof item !== 'object') continue;
    const row = item as {
      id?: unknown;
      device?: { online?: unknown; maintenance?: { state?: unknown } | null } | null;
    };
    if (typeof row.id !== 'string' || !row.device) continue;
    const online = row.device.online === true ? '1' : '0';
    const maint =
      row.device.maintenance && typeof row.device.maintenance.state === 'string'
        ? row.device.maintenance.state
        : '';
    out.set(row.id, `${online}:${maint}`);
  }
  return out;
}

function isDeviceOfflineQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown };
  return candidate.code === 'device_offline';
}

/**
 * Identify currently mounted/active sessions whose remote device connectivity
 * or maintenance state flipped between two catalog snapshots (or whose remote
 * device is now online while an active query still holds a `device_offline`
 * error from an intermediate disconnect), so open remote transcripts and
 * pending operation reconcilers refresh promptly without the daemon flooding
 * hundreds of idle sessions with `session.updated` events.
 */
export function findActiveSessionsWithDeviceStateChange(
  previousCatalog: unknown,
  nextCatalog: unknown,
  activeQueries: readonly {
    readonly queryKey: readonly unknown[];
    readonly state?: { readonly error?: unknown };
  }[],
  sessionKeyIndex: number,
): string[] {
  if (activeQueries.length === 0) return [];
  const activeSessionIds = new Set<string>();
  const offlineErrorSessions = new Set<string>();
  for (const query of activeQueries) {
    const sid = query.queryKey[sessionKeyIndex];
    if (typeof sid !== 'string') continue;
    activeSessionIds.add(sid);
    if (isDeviceOfflineQueryError(query.state?.error)) {
      offlineErrorSessions.add(sid);
    }
  }
  if (activeSessionIds.size === 0) return [];
  const prevStates = extractCatalogDeviceStates(previousCatalog);
  const nextStates = extractCatalogDeviceStates(nextCatalog);
  if (!prevStates || !nextStates) return [];
  const changed: string[] = [];
  for (const id of activeSessionIds) {
    const nextState = nextStates.get(id);
    if (
      prevStates.get(id) !== nextState ||
      (offlineErrorSessions.has(id) && nextState?.startsWith('1:'))
    ) {
      changed.push(id);
    }
  }
  return changed;
}

export function resolveLifecycleIntervals(options: { batchMs?: number; catalogBatchMs?: number }): {
  batchMs: number;
  catalogBatchMs: number;
  detailCooldownMs: number;
} {
  const batchMs = options.batchMs ?? 50;
  const catalogBatchMs =
    options.catalogBatchMs ?? (options.batchMs !== undefined ? options.batchMs : 4000);
  const detailCooldownMs = options.batchMs !== undefined ? 0 : 350;
  if (
    !Number.isFinite(batchMs) ||
    batchMs < 0 ||
    batchMs > 2_147_483_647 ||
    !Number.isFinite(catalogBatchMs) ||
    catalogBatchMs < 0 ||
    catalogBatchMs > 2_147_483_647
  ) {
    throw new TypeError('Invalid pier refresh interval');
  }
  return { batchMs, catalogBatchMs, detailCooldownMs };
}

export function collectActiveDeviceSessionIds(
  cache: QueryClient,
  keys: ReturnType<typeof pierQueryKeys>,
  deviceId: string,
): string[] {
  const prefix = `device.${deviceId}.`;
  const matched = new Set<string>();
  for (const query of cache.getQueryCache().findAll({ queryKey: keys.sessions, type: 'active' })) {
    const sid = query.queryKey[keys.sessions.length];
    if (typeof sid === 'string' && sid.startsWith(prefix)) {
      matched.add(sid);
    }
  }
  return [...matched];
}

export function invalidateActiveDeviceStateChanges(
  cache: QueryClient,
  keys: ReturnType<typeof pierQueryKeys>,
  previousCatalog: unknown,
  nextCatalog: unknown,
): void {
  const changed = findActiveSessionsWithDeviceStateChange(
    previousCatalog,
    nextCatalog,
    cache.getQueryCache().findAll({ queryKey: keys.sessions, type: 'active' }),
    keys.sessions.length,
  );
  for (const sid of changed) {
    queueMicrotask(() => {
      void cache.invalidateQueries({ queryKey: keys.session(sid) }, { cancelRefetch: false });
    });
  }
}

export function isExplicitCatalogResetPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  return (payload as { reason?: unknown }).reason === 'revision_reset';
}

export function hasConversationQueries(
  cache: QueryClient,
  keys: ReturnType<typeof pierQueryKeys>,
  id: string,
  activeOnly: boolean,
): boolean {
  return (
    cache.getQueryCache().findAll({
      queryKey: keys.conversations(id),
      exact: false,
      ...(activeOnly ? { type: 'active' as const } : {}),
    }).length > 0
  );
}

export function createLifecycleQueryOption<T, Resource extends string>(params: {
  queryKey: readonly unknown[];
  resource: Resource;
  sessionId: string | undefined;
  read: (signal: AbortSignal) => Promise<{ data: T; unchanged?: boolean }>;
  onReport: (outcome: {
    resource: Resource;
    sessionId?: string;
    durationMs: number;
    outcome: 'updated' | 'unchanged' | 'error' | 'aborted';
    status?: number;
  }) => void;
}) {
  const { queryKey, resource, sessionId, read, onReport } = params;
  return {
    queryKey,
    retry: false as const,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<T> => {
      const start = performance.now();
      const report = (outcome: 'updated' | 'unchanged' | 'error' | 'aborted', status?: number) =>
        onReport({
          resource,
          sessionId,
          durationMs: performance.now() - start,
          outcome,
          status,
        });
      try {
        const { data, unchanged } = await read(signal);
        signal.throwIfAborted();
        report(unchanged ? 'unchanged' : 'updated');
        return data;
      } catch (error) {
        report(signal.aborted ? 'aborted' : 'error', httpStatus(error));
        throw error;
      }
    },
  };
}
