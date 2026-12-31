import { useEffect, useRef } from 'react';
import { compareIsoTimestamps, resolveReadableSessionWatermark, type Session } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { currentBrowserShareScope } from './draft-scope.ts';

export interface SessionReadCursorSyncState {
  sessionId: string;
  effectiveTs: string;
  active: boolean;
  disabled: boolean;
}
export interface SessionReadCursorSyncControllerOptions {
  markSessionsRead: Pick<PierClient, 'markSessionsRead'>['markSessionsRead'];
  debounceMs?: number;
  isVisible?: () => boolean;
  isShareGuest?: () => boolean;
  onPersisted?: (cursors: Record<string, string>) => void;
}

/**
 * Resolve the server-authoritative readable watermark for a session.
 * Anchored strictly to `lastCompletedAt` (never `updatedAt`, `recencyAt`, or client `Date.now()`).
 */
export function resolveSessionReadWatermark(session: Session | undefined): string {
  return resolveReadableSessionWatermark(session) ?? '';
}

/** Deduplicated, visibility-gated controller writing active session read cursors to Core. */
export function createSessionReadCursorSyncController(
  options: SessionReadCursorSyncControllerOptions,
) {
  const debounceMs = Math.max(0, options.debounceMs ?? 150);
  const isVisible =
    options.isVisible ??
    (() => typeof document === 'undefined' || document.visibilityState === 'visible');
  const isShareGuest = options.isShareGuest ?? (() => Boolean(currentBrowserShareScope()));
  const synced = new Map<string, string>();
  const inflight = new Map<string, string>();
  let latest: SessionReadCursorSyncState = {
    sessionId: '',
    effectiveTs: '',
    active: false,
    disabled: true,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let shareDenied = false;

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const pendingTarget = () => {
    if (disposed || shareDenied || !latest.active || latest.disabled) return undefined;
    if (!latest.sessionId || !latest.effectiveTs || !isVisible() || isShareGuest()) return;
    const prev = synced.get(latest.sessionId);
    if (prev && compareIsoTimestamps(prev, latest.effectiveTs) >= 0) return undefined;
    const activeInflight = inflight.get(latest.sessionId);
    if (activeInflight && compareIsoTimestamps(activeInflight, latest.effectiveTs) >= 0) {
      return undefined;
    }
    return latest;
  };
  const flushNow = () => {
    timer = undefined;
    const target = pendingTarget();
    if (!target) return;
    const { sessionId, effectiveTs } = target;
    synced.set(sessionId, effectiveTs);
    inflight.set(sessionId, effectiveTs);
    // Strictly anchor read progress to the server-authored readable watermark; never use client Date.now().
    void Promise.resolve(
      options.markSessionsRead([sessionId], {
        readAt: effectiveTs,
        seenThrough: effectiveTs,
      }),
    )
      .then((res) => {
        if (!disposed && res?.cursors) {
          options.onPersisted?.(res.cursors);
        }
      })
      .catch((err) => {
        if (synced.get(sessionId) === effectiveTs) synced.delete(sessionId);
        const e =
          err && typeof err === 'object' ? (err as { status?: unknown; code?: unknown }) : null;
        if (e?.status === 403 && e?.code === 'share_scope_denied') shareDenied = true;
        else if (!disposed) console.debug('[web] markSessionsRead failed', err);
      })
      .finally(() => {
        if (inflight.get(sessionId) === effectiveTs) {
          inflight.delete(sessionId);
        }
      });
  };
  const schedule = () => {
    clearTimer();
    if (!pendingTarget()) return;
    if (debounceMs === 0) flushNow();
    else timer = setTimeout(flushNow, debounceMs);
  };
  return {
    update(next: SessionReadCursorSyncState) {
      latest = next;
      schedule();
    },
    onVisibilityChange: () => (isVisible() ? schedule() : clearTimer()),
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}

export function useSessionReadCursorSync(
  api: Pick<PierClient, 'markSessionsRead'>,
  session: Session | undefined,
  active: boolean,
  disabled = false,
) {
  const ref = useRef<ReturnType<typeof createSessionReadCursorSyncController> | null>(null);
  const sessionId = session?.id ?? '';
  const effectiveTs = resolveSessionReadWatermark(session);
  useEffect(() => {
    const ctrl = createSessionReadCursorSyncController({
      markSessionsRead: (ids, opts) => api.markSessionsRead(ids, opts),
    });
    ref.current = ctrl;
    const onVis = () => ctrl.onVisibilityChange();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
      ctrl.dispose();
      ref.current = null;
    };
  }, [api]);
  useEffect(() => {
    ref.current?.update({ sessionId, effectiveTs, active, disabled });
  }, [api, sessionId, effectiveTs, active, disabled]);
}
