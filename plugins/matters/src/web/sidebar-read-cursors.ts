import {
  createSafeReadCursorMap,
  extractReadCursorsFromEvent,
  isForbiddenReadCursorKey,
  resolveMaxReadableWatermark,
} from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { markSessionsReadRequest, readSessionReadCursorsRequest } from '@ai-pier/sdk';
import { compareMatterTimestamps, type MatterWorkspaceSnapshot } from '../model.ts';
import { model } from './sidebar-model.ts';
import { COORD_READ_STORAGE_KEY } from './sidebar-storage.ts';
import { isAbortError } from './web-errors.ts';

export interface SidebarReadCursorsOptions {
  now?: () => number;
}
export type SidebarReadCursors = ReturnType<typeof createSidebarReadCursors>;

function clearLegacyCoordReadStorage(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(COORD_READ_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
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

/**
 * Single source of truth bridge for coordinator read cursors in the Matters sidebar:
 * hydrates strictly from Core `GET /api/sessions/read-cursors`, applies live
 * `session.read_cursors.updated` SSE updates, and persists user-driven reads back to
 * `POST /api/sessions/read-cursors` anchored to server-authored reply watermarks.
 *
 * Never reads or writes unscoped localStorage synthetic baselines so reloads and
 * account switches can never poison authoritative server read cursors.
 */
export function createSidebarReadCursors(
  host: PierWebPluginHost,
  getWorkspace: () => MatterWorkspaceSnapshot | undefined,
  _options?: SidebarReadCursorsOptions,
) {
  clearLegacyCoordReadStorage();
  const coordReadAt: Record<string, string> = createSafeReadCursorMap();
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
      if (isForbiddenReadCursorKey(sessionId) || typeof ts !== 'string' || !ts) continue;
      const prev = serverKnownCursors.get(sessionId);
      if (!prev || compareMatterTimestamps(ts, prev) > 0) serverKnownCursors.set(sessionId, ts);
      const existing = Object.hasOwn(coordReadAt, sessionId) ? coordReadAt[sessionId] : undefined;
      // Authoritative server cursor always replaces in-memory synthetic baselines instead of taking max.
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
    }
    return changed;
  }

  function collectCoordinatorSessionIds(): string[] | undefined {
    const workspace = getWorkspace();
    if (!workspace) return undefined;
    const ids = new Set<string>();
    for (const b of workspace.bindings) {
      if (b.role === 'coordinator' && b.sessionId && !isForbiddenReadCursorKey(b.sessionId)) {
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

  function persistCoordinatorRead(sessionId: string, watermark: string): void {
    if (!canSyncWithServer() || !sessionId || isForbiddenReadCursorKey(sessionId) || !watermark) {
      return;
    }
    const known = serverKnownCursors.get(sessionId);
    if (known && compareMatterTimestamps(known, watermark) >= 0) return;
    const dispatched = dispatchedActivityAt.get(sessionId);
    if (dispatched && compareMatterTimestamps(dispatched, watermark) >= 0) return;

    dispatchedActivityAt.set(sessionId, watermark);
    void markSessionsReadRequest(requestJson, [sessionId], {
      readAt: watermark,
      seenThrough: watermark,
    })
      .then((res) => {
        if (!disposed && mergeServerCursors(res.cursors)) host.invalidate();
      })
      .catch((err: unknown) => {
        if (dispatchedActivityAt.get(sessionId) === watermark) {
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
    const toPersist: Array<{ sessionId: string; watermark: string }> = [];

    for (const b of m.bindingBySession.values()) {
      if (b.role !== 'coordinator') continue;
      const session = sessionById.get(b.sessionId);
      const existing = Object.hasOwn(coordReadAt, b.sessionId)
        ? coordReadAt[b.sessionId]
        : undefined;
      const isExplicit = b.sessionId === explicitReadSessionId;
      // Anchor strictly to server-authored reply watermarks (never client Date.now() or session.updatedAt).
      const replyWatermark = resolveMaxReadableWatermark(session?.lastCompletedAt, b.lastReplyAt);

      if (!existing) {
        const baseline = replyWatermark ?? resolveMaxReadableWatermark(b.updatedAt);
        if (isExplicit && baseline) {
          syntheticBaselineIds.delete(b.sessionId);
          coordReadAt[b.sessionId] = baseline;
          changed = true;
          toPersist.push({ sessionId: b.sessionId, watermark: baseline });
          continue;
        }
        // Wait for initial server hydration before creating an in-memory-only baseline for
        // legacy coordinators with no server cursor; never persist synthetic baselines to storage.
        if (serverHydrated && !serverKnownCursors.has(b.sessionId) && baseline) {
          coordReadAt[b.sessionId] = baseline;
          syntheticBaselineIds.add(b.sessionId);
          changed = true;
        }
        continue;
      }

      const hasUnread = !!replyWatermark && compareMatterTimestamps(replyWatermark, existing) > 0;
      if ((isExplicit || b.sessionId === activeSelected) && hasUnread && replyWatermark) {
        syntheticBaselineIds.delete(b.sessionId);
        coordReadAt[b.sessionId] = replyWatermark;
        changed = true;
        toPersist.push({ sessionId: b.sessionId, watermark: replyWatermark });
      } else if (isExplicit && replyWatermark) {
        syntheticBaselineIds.delete(b.sessionId);
        toPersist.push({ sessionId: b.sessionId, watermark: replyWatermark });
      }
    }

    if (changed) {
      coordReadVersion += 1;
    }
    for (const item of toPersist) {
      persistCoordinatorRead(item.sessionId, item.watermark);
    }
    return changed;
  }

  const unsubscribeEvents =
    host.onEvent?.((event) => {
      if (disposed) return;
      const incoming = extractReadCursorsFromEvent(event);
      if (incoming && mergeServerCursors(incoming)) host.invalidate();
    }) ?? (() => {});

  const onVisibilityChange = () => {
    if (!disposed && typeof document !== 'undefined' && document.visibilityState === 'visible') {
      refreshFromServer();
    }
  };
  const onOnline = () => {
    if (!disposed) refreshFromServer();
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', onOnline);
  }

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
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', onOnline);
      }
      unsubscribeEvents();
    },
  };
}
