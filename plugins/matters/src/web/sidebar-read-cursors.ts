import type { PierEvent } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  isForbiddenCursorKey,
  markSessionsReadRequest,
  readSessionReadCursorsRequest,
} from '@ai-pier/sdk';
import { compareMatterTimestamps, type MatterWorkspaceSnapshot } from '../model.ts';
import { model } from './sidebar-model.ts';
import {
  COORD_READ_STORAGE_KEY,
  readStorageStringMap,
  writeStorageStringMap,
} from './sidebar-storage.ts';
import { isAbortError } from './web-errors.ts';

export interface SidebarReadCursorsOptions {
  now?: () => number;
}
export type SidebarReadCursors = ReturnType<typeof createSidebarReadCursors>;

function maxTimestamp(...values: Array<string | undefined>): string {
  let best = '';
  for (const v of values) if (v && (!best || compareMatterTimestamps(v, best) > 0)) best = v;
  return best;
}

function isShareGuestLocation(): boolean {
  return (
    typeof location !== 'undefined' &&
    location.hash.length > 1 &&
    Boolean(new URLSearchParams(location.hash.slice(1)).get('share'))
  );
}

function isShareScopeDeniedError(err: unknown): boolean {
  const c = err && typeof err === 'object' ? (err as { status?: unknown; code?: unknown }) : null;
  return c?.status === 403 && c?.code === 'share_scope_denied';
}

function extractReadCursorsFromEvent(event: PierEvent): Record<string, string> | undefined {
  if (event.type !== 'session.read_cursors.updated') return undefined;
  const raw =
    event.payload && typeof event.payload === 'object' ? event.payload.cursors : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isForbiddenCursorKey(id) || typeof value !== 'string' || !value) continue;
    out[id] = value;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/**
 * Single source of truth bridge for coordinator read cursors in the Matters sidebar:
 * hydrates from Core `GET /api/sessions/read-cursors`, applies live `session.read_cursors.updated`
 * SSE updates, and persists user-driven reads back to `POST /api/sessions/read-cursors`.
 */
export function createSidebarReadCursors(
  host: PierWebPluginHost,
  getWorkspace: () => MatterWorkspaceSnapshot | undefined,
  options?: SidebarReadCursorsOptions,
) {
  const now = options?.now ?? Date.now;
  const coordReadAt: Record<string, string> = readStorageStringMap(COORD_READ_STORAGE_KEY);
  let coordReadVersion = 0;
  let disposed = false;
  let shareDenied = false;
  let serverHydrated = typeof host.request !== 'function';
  let fetchAbort: AbortController | undefined;
  let fetchSeq = 0;
  const serverKnownCursors = new Map<string, string>();
  const syntheticBaselineIds = new Set<string>();
  const dispatchedActivityAt = new Map<string, string>();
  const requestJson = <T>(path: string, init: RequestInit) => host.request<T>(path, init);

  function canSyncWithServer(): boolean {
    if (disposed || shareDenied || typeof host.request !== 'function') return false;
    if (isShareGuestLocation() || host.getState().disconnected === true) return false;
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  function mergeServerCursors(incoming: Readonly<Record<string, string>>): boolean {
    let changed = false;
    for (const [sessionId, ts] of Object.entries(incoming)) {
      if (isForbiddenCursorKey(sessionId) || typeof ts !== 'string' || !ts) continue;
      const prev = serverKnownCursors.get(sessionId);
      if (!prev || compareMatterTimestamps(ts, prev) > 0) serverKnownCursors.set(sessionId, ts);
      const existing = coordReadAt[sessionId];
      // Authoritative server cursor always replaces synthetic local baselines instead of taking max.
      if (syntheticBaselineIds.has(sessionId)) {
        syntheticBaselineIds.delete(sessionId);
        if (existing !== ts) {
          coordReadAt[sessionId] = ts;
          changed = true;
        }
        continue;
      }
      if (!existing || compareMatterTimestamps(ts, existing) > 0) {
        coordReadAt[sessionId] = ts;
        changed = true;
      }
    }
    if (changed) {
      coordReadVersion += 1;
      writeStorageStringMap(COORD_READ_STORAGE_KEY, coordReadAt);
    }
    return changed;
  }

  function collectCoordinatorSessionIds(): string[] | undefined {
    const workspace = getWorkspace();
    if (!workspace) return undefined;
    const ids = new Set<string>();
    for (const b of workspace.bindings) {
      if (b.role === 'coordinator' && b.sessionId && !isForbiddenCursorKey(b.sessionId)) {
        ids.add(b.sessionId);
      }
    }
    return [...ids];
  }

  function refreshFromServer(): void {
    if (!canSyncWithServer()) return;
    const coordinatorIds = collectCoordinatorSessionIds();
    if (coordinatorIds !== undefined && coordinatorIds.length === 0) return;
    fetchAbort?.abort();
    const controller = new AbortController();
    fetchAbort = controller;
    const seq = ++fetchSeq;
    void readSessionReadCursorsRequest(requestJson, {
      ...(coordinatorIds !== undefined && { sessionIds: coordinatorIds }),
      signal: controller.signal,
    })
      .then((cursors) => {
        if (disposed || fetchSeq !== seq) return;
        serverHydrated = true;
        const merged = mergeServerCursors(cursors);
        const synced = syncCoordReadCursors();
        if (merged || synced) host.invalidate();
      })
      .catch((err: unknown) => {
        if (disposed || fetchSeq !== seq || isAbortError(err)) return;
        if (isShareScopeDeniedError(err)) shareDenied = true;
        else console.debug('[matters] failed to read session read cursors', err);
      })
      .finally(() => {
        if (fetchSeq === seq && fetchAbort === controller) fetchAbort = undefined;
      });
  }

  function persistCoordinatorRead(sessionId: string, readAt: string, activityAt: string): void {
    if (!canSyncWithServer() || !sessionId || isForbiddenCursorKey(sessionId) || !readAt) return;
    const known = serverKnownCursors.get(sessionId);
    if (known && compareMatterTimestamps(known, activityAt) >= 0) return;
    const dispatched = dispatchedActivityAt.get(sessionId);
    if (dispatched && compareMatterTimestamps(dispatched, activityAt) >= 0) return;

    dispatchedActivityAt.set(sessionId, activityAt);
    void markSessionsReadRequest(requestJson, [sessionId], { readAt })
      .then((res) => {
        if (!disposed && mergeServerCursors(res.cursors)) host.invalidate();
      })
      .catch((err: unknown) => {
        if (dispatchedActivityAt.get(sessionId) === activityAt) {
          dispatchedActivityAt.delete(sessionId);
        }
        if (disposed || isAbortError(err)) return;
        if (isShareScopeDeniedError(err)) shareDenied = true;
        else console.debug('[matters] failed to persist session read cursor', err);
      });
  }

  function syncCoordReadCursors(explicitReadSessionId?: string): boolean {
    const workspace = getWorkspace();
    if (!workspace) return false;
    const m = model(workspace);
    const state = host.getState();
    const sessionById = new Map(state.sessions.map((s) => [s.id, s]));
    const visibleNow = typeof document === 'undefined' || document.visibilityState === 'visible';
    const activeSelected =
      visibleNow && state.consoleActive !== false ? (state.selectedSessionId ?? '') : '';
    let changed = false;
    const toPersist: Array<{ sessionId: string; readAt: string; activityAt: string }> = [];

    for (const b of m.bindingBySession.values()) {
      if (b.role !== 'coordinator') continue;
      const session = sessionById.get(b.sessionId);
      const existing = coordReadAt[b.sessionId];
      const isExplicit = b.sessionId === explicitReadSessionId;
      const activityAt = maxTimestamp(b.lastReplyAt, session?.updatedAt);

      if (!existing) {
        const baseline = maxTimestamp(activityAt, b.updatedAt);
        if (isExplicit && baseline) {
          const readAt = maxTimestamp(new Date(now()).toISOString(), activityAt || baseline);
          if (readAt) {
            syntheticBaselineIds.delete(b.sessionId);
            coordReadAt[b.sessionId] = readAt;
            changed = true;
            toPersist.push({ sessionId: b.sessionId, readAt, activityAt: activityAt || baseline });
          }
          continue;
        }
        // Wait for initial server hydration before synthesizing local baselines so cold starts
        // never swallow authoritative older server cursors; never batch-POST synthetic baselines.
        if (serverHydrated && !serverKnownCursors.has(b.sessionId) && baseline) {
          coordReadAt[b.sessionId] = baseline;
          syntheticBaselineIds.add(b.sessionId);
          changed = true;
        }
        continue;
      }

      const hasUnread = !!b.lastReplyAt && compareMatterTimestamps(b.lastReplyAt, existing) > 0;
      if ((isExplicit || b.sessionId === activeSelected) && hasUnread) {
        const readAt = maxTimestamp(
          new Date(now()).toISOString(),
          b.lastReplyAt,
          session?.updatedAt,
        );
        if (readAt && compareMatterTimestamps(readAt, existing) > 0) {
          syntheticBaselineIds.delete(b.sessionId);
          coordReadAt[b.sessionId] = readAt;
          changed = true;
        }
        if (readAt) {
          toPersist.push({ sessionId: b.sessionId, readAt, activityAt: activityAt || readAt });
        }
      } else if (isExplicit && activityAt) {
        syntheticBaselineIds.delete(b.sessionId);
        const readAt = maxTimestamp(new Date(now()).toISOString(), activityAt, existing);
        if (readAt) toPersist.push({ sessionId: b.sessionId, readAt, activityAt });
      }
    }

    if (changed) {
      coordReadVersion += 1;
      writeStorageStringMap(COORD_READ_STORAGE_KEY, coordReadAt);
    }
    for (const item of toPersist) {
      persistCoordinatorRead(item.sessionId, item.readAt, item.activityAt);
    }
    return changed;
  }

  const unsubscribeEvents =
    host.onEvent?.((event) => {
      if (disposed) return;
      const incoming = extractReadCursorsFromEvent(event);
      if (incoming && mergeServerCursors(incoming)) host.invalidate();
    }) ?? (() => {});

  refreshFromServer();

  return {
    coordReadAt,
    get coordReadVersion() {
      return coordReadVersion;
    },
    syncCoordReadCursors,
    markCoordinatorRead(sessionId: string) {
      if (syncCoordReadCursors(sessionId)) host.invalidate();
    },
    refreshFromServer,
    dispose() {
      disposed = true;
      fetchAbort?.abort();
      fetchAbort = undefined;
      unsubscribeEvents();
    },
  };
}
