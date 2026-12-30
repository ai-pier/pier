import { useCallback, useEffect, useMemo } from 'react';
import {
  createPrincipalStateStore,
  type PierClient,
  type PrincipalStateStore,
  type SharedEventStream,
} from '@ai-pier/sdk';
import { useAttentionDismissals } from '../useAttentionDismissals.ts';
import { createReadingCoordinator, type ReadingCoordinator } from './reading-coordinator.ts';

export interface UseWorkspaceStateSyncOptions {
  api: PierClient;
  eventStream: SharedEventStream;
  demo: boolean;
  disconnected: boolean;
  unauthorized: boolean;
}

export interface WorkspaceStateSync {
  principalStateStore: PrincipalStateStore;
  readingCoordinator: ReadingCoordinator;
  refreshPrincipalState: () => void;
  dismissals: Record<string, string>;
  attentionError: string;
  dismissAttention: ReturnType<typeof useAttentionDismissals>['dismissAttention'];
  restoreAttention: ReturnType<typeof useAttentionDismissals>['restoreAttention'];
}

/**
 * Owns the Workspace's shared `PrincipalStateStore` (read cursors + versioned attention
 * dismissals) and `ReadingCoordinator` (pane-driven read confirmation), and aligns
 * authoritative principal state on initial load, SSE reconnect, PWA resume
 * (`visibilitychange` / `pageshow`), and browser `online` recovery.
 */
export function useWorkspaceStateSync({
  api,
  eventStream,
  demo,
  disconnected,
  unauthorized,
}: UseWorkspaceStateSyncOptions): WorkspaceStateSync {
  const principalStateStore = useMemo(
    () =>
      createPrincipalStateStore({
        client: api,
        eventStream,
        disabled: demo,
      }),
    [api, eventStream, demo],
  );

  const readingCoordinator = useMemo(
    () =>
      createReadingCoordinator({
        markSessionsRead: (ids, opts) => api.markSessionsRead(ids, opts),
        onPersisted: (cursors) => {
          principalStateStore.applyReadCursors(cursors);
        },
      }),
    [api, principalStateStore],
  );

  const disabled = demo || disconnected || unauthorized;

  useEffect(() => {
    readingCoordinator.setDisabled(disabled);
  }, [readingCoordinator, disabled]);

  useEffect(() => {
    return () => {
      readingCoordinator.dispose();
      principalStateStore.dispose();
    };
  }, [readingCoordinator, principalStateStore]);

  const refreshPrincipalState = useCallback(() => {
    if (demo || unauthorized) return;
    void principalStateStore.refresh();
  }, [demo, unauthorized, principalStateStore]);

  // Initial hydration when authenticated and online.
  useEffect(() => {
    if (demo || unauthorized || disconnected) return;
    void principalStateStore.refresh();
  }, [demo, unauthorized, disconnected, principalStateStore]);

  // PWA resume (`visibilitychange` -> visible, `pageshow.persisted`) and network recovery (`online`).
  useEffect(() => {
    if (demo) return;
    const onVisibilityChange = () => {
      readingCoordinator.onVisibilityChange();
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        !unauthorized
      ) {
        void principalStateStore.refresh();
      }
    };
    const onOnline = () => {
      if (!unauthorized) {
        void principalStateStore.refresh();
      }
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && !unauthorized) {
        void principalStateStore.refresh();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline);
      window.addEventListener('pageshow', onPageShow);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('pageshow', onPageShow);
      }
    };
  }, [demo, unauthorized, principalStateStore, readingCoordinator]);

  const attention = useAttentionDismissals(api, demo, principalStateStore);

  return {
    principalStateStore,
    readingCoordinator,
    refreshPrincipalState,
    ...attention,
  };
}
