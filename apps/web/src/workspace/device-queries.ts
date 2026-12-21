import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { Session } from '@ai-pier/core';

/** Minimum passive refresh interval when catalog revisions churn without device changes. */
export const PASSIVE_DEVICE_REFRESH_MIN_INTERVAL_MS = 15_000;

/** Device lists shown by the new-session form and the Devices dialog. */
export function invalidateDeviceQueries(cache: QueryClient): void {
  void cache.invalidateQueries({ queryKey: ['new-session-devices'] });
  void cache.invalidateQueries({ queryKey: ['devices'] });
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

export interface CatalogDeviceRefreshController {
  shouldRefresh(catalogRevision: number | undefined, sessions?: readonly Session[]): boolean;
}

/**
 * Decides whether a passive `catalogRevision` advance warrants invalidating
 * `/api/devices` queries:
 * - Captures the initial baseline revision without an extra startup refetch.
 * - Immediately refreshes (0 ms delay) whenever the visible device signature changes.
 * - Throttles signature-unchanged revisions to at most once per `minIntervalMs`.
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

  return {
    shouldRefresh(catalogRevision: number | undefined, sessions?: readonly Session[]): boolean {
      if (catalogRevision === undefined || previousRevision === catalogRevision) return false;
      const nextSignature = sessions !== undefined ? catalogDeviceSignature(sessions) : undefined;
      if (previousRevision === undefined) {
        previousRevision = catalogRevision;
        previousSignature = nextSignature;
        lastRefreshAt = now();
        return false;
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
        return true;
      }
      if (currentTime - lastRefreshAt >= minIntervalMs) {
        lastRefreshAt = currentTime;
        return true;
      }
      return false;
    },
  };
}

/** Re-read device lists on real device state changes or throttled passive catalog revisions. */
export function useCatalogRevisionDeviceRefresh(
  cache: QueryClient,
  catalogRevision: number | undefined,
  sessions?: readonly Session[],
  minIntervalMs: number = PASSIVE_DEVICE_REFRESH_MIN_INTERVAL_MS,
): void {
  const controllerRef = useRef<CatalogDeviceRefreshController | undefined>(undefined);
  if (!controllerRef.current) {
    controllerRef.current = createCatalogDeviceRefreshController({ minIntervalMs });
  }
  useEffect(() => {
    if (controllerRef.current!.shouldRefresh(catalogRevision, sessions)) {
      invalidateDeviceQueries(cache);
    }
  }, [cache, catalogRevision, sessions]);
}
