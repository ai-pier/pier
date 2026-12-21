import { useCallback, useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { SessionList } from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import type { WorkspaceLifecycle } from '../SessionThreadPane.tsx';
import {
  hasServerVersionChanged,
  normalizeServerVersion,
  usePullToRefresh,
  type PullRefreshOutcome,
  type PullToRefreshState,
} from './usePullToRefresh.ts';

export interface UseWorkspacePullRefreshOptions {
  api: PierClient;
  cache: QueryClient;
  lifecycle: WorkspaceLifecycle;
  scrollElement: HTMLElement | null;
  enabled: boolean;
  disconnected: boolean;
  retryConnection: () => void;
  selected: string;
  onBumpPluginRefresh: () => void;
}

/**
 * Coordinates mobile session-list pull-to-refresh:
 * 1. Re-establishes SSE if disconnected;
 * 2. Wakes backend catalog refresh (gracefully skipping non-admin 403), invalidates
 *    catalog/workspace/plugin query caches, and nudges plugin workspace listeners;
 * 3. Probes `/healthz` against the startup server version and reloads on upgrade.
 */
export function useWorkspacePullRefresh({
  api,
  cache,
  lifecycle,
  scrollElement,
  enabled,
  disconnected,
  retryConnection,
  selected,
  onBumpPluginRefresh,
}: UseWorkspacePullRefreshOptions): PullToRefreshState {
  const initialVersionRef = useRef<string | undefined>(undefined);
  const disconnectedRef = useRef(disconnected);
  disconnectedRef.current = disconnected;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const retryRef = useRef(retryConnection);
  retryRef.current = retryConnection;
  const bumpPluginRef = useRef(onBumpPluginRefresh);
  bumpPluginRef.current = onBumpPluginRefresh;

  useEffect(() => {
    initialVersionRef.current = undefined;
    if (typeof api.health !== 'function') return;
    const controller = new AbortController();
    void api
      .health({ signal: controller.signal })
      .then((info) => {
        if (controller.signal.aborted) return;
        const version = normalizeServerVersion(info?.version);
        if (version) initialVersionRef.current = version;
      })
      .catch(() => {
        /* Startup probe is best-effort; first pull will capture baseline if needed. */
      });
    return () => controller.abort();
  }, [api]);

  const handleRefresh = useCallback(async (): Promise<PullRefreshOutcome> => {
    if (disconnectedRef.current) {
      retryRef.current();
    }

    const healthPromise =
      typeof api.health === 'function'
        ? api.health().catch(() => undefined)
        : Promise.resolve(undefined);

    const revisionBefore = cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog
      ?.revision;

    if (typeof api.refreshCatalog === 'function') {
      try {
        await api.refreshCatalog();
      } catch (error) {
        // Non-admin principals cannot invoke POST /api/sessions/refresh (403);
        // they still receive fresh directory reads via GET /api/sessions below.
        if (!(error instanceof PierClientError && (error.status === 403 || error.status === 404))) {
          /* Let the catalog query invalidation below determine final availability. */
        }
      }
    }

    const invalidations: Promise<unknown>[] = [
      cache.invalidateQueries({ queryKey: lifecycle.keys.catalog }),
      cache.invalidateQueries({ queryKey: ['devices'] }),
      cache.invalidateQueries({ queryKey: ['new-session-devices'] }),
      cache.invalidateQueries({ queryKey: ['runtimes'] }),
      cache.invalidateQueries({ queryKey: ['providers'] }),
      cache.invalidateQueries({ queryKey: ['attention-dismissals'] }),
    ];
    const currentSelected = selectedRef.current;
    if (currentSelected) {
      invalidations.push(
        cache.invalidateQueries({ queryKey: lifecycle.keys.session(currentSelected) }),
      );
    }
    await Promise.allSettled(invalidations);

    const revisionAfter = cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog
      ?.revision;
    if (revisionAfter === revisionBefore) {
      bumpPluginRef.current();
    }

    const health = await healthPromise;
    const latestVersion = normalizeServerVersion(health?.version);
    if (hasServerVersionChanged(initialVersionRef.current, latestVersion)) {
      return 'reloading';
    }
    if (!initialVersionRef.current && latestVersion) {
      initialVersionRef.current = latestVersion;
    }

    const catalogState = cache.getQueryState(lifecycle.keys.catalog);
    return catalogState?.status === 'error' ? 'failed' : 'updated';
  }, [api, cache, lifecycle]);

  return usePullToRefresh({
    scrollElement,
    enabled,
    onRefresh: handleRefresh,
  });
}
