import { useEffect, useMemo, useRef } from 'react';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import type { Session } from '@ai-pier/core';
import type { PierClient, SharedEventStream } from '@ai-pier/sdk';

/** Minimum passive refresh interval when catalog revisions churn without device changes. */
export const PASSIVE_DEVICE_REFRESH_MIN_INTERVAL_MS = 15_000;

/** Device lists shown by the new-session form and the Devices dialog. */
export function invalidateDeviceQueries(cache: QueryClient): void {
  void cache.invalidateQueries({ queryKey: ['new-session-devices'] });
  void cache.invalidateQueries({ queryKey: ['devices'] });
}

/** Refresh low-churn workspace metadata queries after an SSE disconnect/reconnect cycle. */
export function invalidateWorkspaceMetadataOnReconnect(cache: QueryClient): void {
  invalidateDeviceQueries(cache);
  void cache.invalidateQueries({ queryKey: ['runtimes', ''] });
  void cache.invalidateQueries({ queryKey: ['providers'] });
  void cache.invalidateQueries({ queryKey: ['plugins'] });
}

/** Cached provider id -> label map (refreshed on mutations & SSE reconnect, not window focus). */
export function useProviderLabels(api: PierClient): Map<string, string> {
  const providersQuery = useQuery({
    queryKey: ['providers'],
    queryFn: ({ signal }) => api.providers({ signal }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  return useMemo(
    () => new Map((providersQuery.data ?? []).map((p) => [p.id, p.label])),
    [providersQuery.data],
  );
}

/**
 * Deterministic signature of all remote devices visible in the current catalog
 * snapshot (identity, display name, online state, availability, and maintenance).
 * Unchanged signatures mean the revision bump was pure session churn.
 */
export function catalogDeviceSignature(sessions: readonly Session[] | undefined): string {
  if (!sessions?.length) return '';
  const byId = new Map<string, NonNullable<Session['device']>>();
  for (const session of sessions) {
    if (session.device && !byId.has(session.device.id)) {
      byId.set(session.device.id, session.device);
    }
  }
  if (!byId.size) return '';
  return [...byId.values()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(
      (d) =>
        `${d.id}\0${d.name}\0${d.online ? 1 : 0}\0${d.sourceUnavailable ? 1 : 0}\0${d.maintenance?.state ?? ''}\0${d.maintenance?.at ?? ''}\0${d.maintenance?.expectedReturnSec ?? ''}`,
    )
    .join('\n');
}

export interface CatalogDeviceRefreshDecision {
  refreshNow: boolean;
  /** Remaining cooldown (ms) before a single trailing refresh should run. */
  trailingDelayMs?: number;
}

export interface CatalogDeviceRefreshController {
  shouldRefresh(catalogRevision: number | undefined, sessions?: readonly Session[]): boolean;
  evaluate(
    catalogRevision: number | undefined,
    sessions?: readonly Session[],
  ): CatalogDeviceRefreshDecision;
  recordTrailingRefresh(): void;
}

/**
 * Decides whether a passive `catalogRevision` advance warrants invalidating
 * `/api/devices` queries:
 * - Captures the initial baseline revision without an extra startup refetch.
 * - Immediately refreshes (0 ms delay) whenever the visible device signature changes.
 * - Throttles signature-unchanged revisions to at most once per `minIntervalMs`
 *   and returns `trailingDelayMs` so callers schedule a single trailing refresh.
 */
export function createCatalogDeviceRefreshController(options?: {
  minIntervalMs?: number;
  now?: () => number;
}): CatalogDeviceRefreshController {
  const minIntervalMs = options?.minIntervalMs ?? PASSIVE_DEVICE_REFRESH_MIN_INTERVAL_MS;
  const now = options?.now ?? Date.now;
  let previousRevision: number | undefined;
  let previousSignature: string | undefined;
  let lastRefreshAt = now();

  function evaluate(
    catalogRevision: number | undefined,
    sessions?: readonly Session[],
  ): CatalogDeviceRefreshDecision {
    if (catalogRevision === undefined || previousRevision === catalogRevision) {
      return { refreshNow: false };
    }
    const nextSignature = sessions !== undefined ? catalogDeviceSignature(sessions) : undefined;
    if (previousRevision === undefined) {
      previousRevision = catalogRevision;
      previousSignature = nextSignature;
      lastRefreshAt = now();
      return { refreshNow: false };
    }
    previousRevision = catalogRevision;
    const signatureChanged =
      nextSignature !== undefined &&
      previousSignature !== undefined &&
      nextSignature !== previousSignature;
    if (nextSignature !== undefined) previousSignature = nextSignature;
    const currentTime = now();
    if (signatureChanged) {
      lastRefreshAt = currentTime;
      return { refreshNow: true };
    }
    const elapsed = currentTime - lastRefreshAt;
    if (elapsed >= minIntervalMs) {
      lastRefreshAt = currentTime;
      return { refreshNow: true };
    }
    return {
      refreshNow: false,
      trailingDelayMs: Math.max(1, minIntervalMs - elapsed),
    };
  }

  return {
    evaluate,
    shouldRefresh(catalogRevision: number | undefined, sessions?: readonly Session[]): boolean {
      return evaluate(catalogRevision, sessions).refreshNow;
    },
    recordTrailingRefresh() {
      lastRefreshAt = now();
    },
  };
}

export interface CatalogDeviceRefreshScheduler {
  observe(catalogRevision: number | undefined, sessions?: readonly Session[]): void;
  hasPendingTrailing(): boolean;
  dispose(): void;
}

/**
 * Coalesces signature-unchanged passive `catalogRevision` updates inside the
 * cooldown window into a single trailing refresh so sessionless devices coming
 * online or changing creation capabilities are never dropped.
 */
export function createCatalogDeviceRefreshScheduler(options: {
  onRefresh: () => void;
  minIntervalMs?: number;
  now?: () => number;
}): CatalogDeviceRefreshScheduler {
  const controller = createCatalogDeviceRefreshController({
    minIntervalMs: options.minIntervalMs,
    now: options.now,
  });
  let trailingTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function clearTrailing() {
    if (trailingTimer !== undefined) {
      clearTimeout(trailingTimer);
      trailingTimer = undefined;
    }
  }

  return {
    observe(catalogRevision: number | undefined, sessions?: readonly Session[]) {
      if (disposed) return;
      const decision = controller.evaluate(catalogRevision, sessions);
      if (decision.refreshNow) {
        clearTrailing();
        options.onRefresh();
        return;
      }
      if (decision.trailingDelayMs !== undefined && trailingTimer === undefined) {
        trailingTimer = setTimeout(() => {
          trailingTimer = undefined;
          if (disposed) return;
          controller.recordTrailingRefresh();
          options.onRefresh();
        }, decision.trailingDelayMs);
      }
    },
    hasPendingTrailing() {
      return trailingTimer !== undefined;
    },
    dispose() {
      disposed = true;
      clearTrailing();
    },
  };
}

/**
 * Re-read device lists ONLY on real device state changes (observed device signature delta
 * in catalog sessions or explicit `device.status` SSE notifications covering sessionless
 * devices). Never triggers periodic polling from unrelated session/catalog churn.
 */
export function useCatalogRevisionDeviceRefresh(
  cache: QueryClient,
  catalogRevision: number | undefined,
  sessions?: readonly Session[],
  eventStream?: Pick<SharedEventStream, 'subscribe'>,
): void {
  const prevSignatureRef = useRef<string | undefined>(undefined);
  const initializedRef = useRef(false);

  useEffect(() => {
    if (!eventStream) return;
    return eventStream.subscribe(() => {}, {
      onDeviceStatus: () => {
        invalidateDeviceQueries(cache);
      },
    });
  }, [cache, eventStream]);

  useEffect(() => {
    if (catalogRevision === undefined || sessions === undefined) return;
    const nextSignature = catalogDeviceSignature(sessions);
    if (!initializedRef.current) {
      initializedRef.current = true;
      prevSignatureRef.current = nextSignature;
      return;
    }
    if (nextSignature !== prevSignatureRef.current) {
      prevSignatureRef.current = nextSignature;
      invalidateDeviceQueries(cache);
    }
  }, [cache, catalogRevision, sessions]);
}
