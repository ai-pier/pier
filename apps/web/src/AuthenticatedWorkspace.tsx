import { Suspense, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { seedWorkspaceAccess } from '@ai-pier/react/shell';
import { AccessGate } from './AccessGate.tsx';
import { BootSkeleton } from './BootSkeleton.tsx';
import { lazyWithChunkRecovery } from './chunk-recovery.ts';
import type { ThemeMode } from './orchestration.ts';
import { pierKeys } from './pier-cache.ts';
import {
  consumeLegacySessionTokenFlag,
  consumeTokenFromFragmentFlag,
  defaultDraftStore,
  forgetPasswordSession,
  hasUnsavedEphemeralDrafts,
  readToken,
  resolveAuthenticatedDraftScope,
  selectActiveWorkspaceScope,
  setDraftAccountScope,
} from './environment.ts';
import { refreshWebSession } from './auth-session.ts';
import { Workspace } from './Workspace.tsx';
import {
  ATTENTION_DISMISSALS_QUERY_KEY,
  fetchAttentionDismissalsSnapshot,
} from './useAttentionDismissals.ts';
import type { ParsedPairConfirmRequest } from './pair-url.ts';

const NodeRedirectView = lazyWithChunkRecovery(() =>
  import('./NodeRedirectView.tsx').then((mod) => ({ default: mod.NodeRedirectView })),
);
const PairConfirmView = lazyWithChunkRecovery(() =>
  import('./PairConfirmView.tsx').then((mod) => ({ default: mod.PairConfirmView })),
);

export function AuthenticatedWorkspace({
  api,
  onGranted,
  onLoggedOut,
  theme,
  onToggleTheme,
  pairRequest,
  pairRequestKey,
  onClosePairRequest,
}: {
  api: PierClient;
  onGranted(token: string): void;
  onLoggedOut(): void;
  theme: ThemeMode;
  onToggleTheme(): void;
  pairRequest: ParsedPairConfirmRequest | null;
  pairRequestKey: number;
  onClosePairRequest(): void;
}) {
  const cache = useQueryClient();
  const [roleSettled, setRoleSettled] = useState(false);
  const [unverifiedScopeId] = useState(() => crypto.randomUUID());
  const mountedScopeRef = useRef<string | undefined>(undefined);
  const [, bumpEphemeralCheck] = useState(0);
  const devicesQuery = useQuery({
    queryKey: ['devices'],
    queryFn: ({ signal }) => api.devices({ signal }),
    refetchInterval: (query) => (query.state.data?.role === 'node' ? 3000 : false),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const accessQuery = useQuery({
    queryKey: ['access'],
    queryFn: async ({ signal }) => {
      const info = await api.access({ signal });
      seedWorkspaceAccess(api, info);
      return info;
    },
    retry: false,
    refetchOnWindowFocus: (query) => query.state.status === 'error',
    refetchOnReconnect: (query) => query.state.status === 'error',
  });

  const authUnauthorized =
    (devicesQuery.error instanceof PierClientError && devicesQuery.error.status === 401) ||
    (accessQuery.error instanceof PierClientError && accessQuery.error.status === 401);
  const isNodeRole = devicesQuery.data?.role === 'node';
  const confirmedNonNode = !authUnauthorized && devicesQuery.data !== undefined && !isNodeRole;

  if (!roleSettled && !devicesQuery.isPending && !accessQuery.isPending) {
    setRoleSettled(true);
  }

  // Parallel boot prefetch: kick off catalog and attention dismissals alongside
  // /api/devices + /api/access so Workspace mounts with data already ready or
  // in-flight (zero extra RTT, zero duplicate requests).
  useEffect(() => {
    if (authUnauthorized || isNodeRole) return;
    void cache.prefetchQuery({
      queryKey: pierKeys.catalog,
      queryFn: ({ signal }) => api.list({ signal }),
      retry: false,
    });
    void cache.prefetchQuery({
      queryKey: ATTENTION_DISMISSALS_QUERY_KEY,
      queryFn: ({ signal }) => fetchAttentionDismissalsSnapshot(api, signal),
      retry: false,
    });
  }, [api, cache, authUnauthorized, isNodeRole]);

  // Upgrade `#token=` admin fragment credentials or legacy `sessionStorage['ai-pier.token']`
  // credentials into a revocable web_session + HttpOnly cookie in the background once
  // /api/access confirms admin identity (no remount, no duplicate /api/access).
  useEffect(() => {
    if (!accessQuery.data?.isAdmin) return;
    const fromFragment = consumeTokenFromFragmentFlag();
    const fromLegacySession = consumeLegacySessionTokenFlag();
    if (!fromFragment && !fromLegacySession) return;
    const currentToken = readToken();
    if (!currentToken) return;
    let cancelled = false;
    void refreshWebSession({
      allowLegacyMigration: fromLegacySession,
      bearerToken: currentToken,
    })
      .then((res) => {
        if (!cancelled && res.status === 'ok') {
          api.setToken(res.token);
        }
      })
      .catch((error: unknown) => {
        console.debug('[ai-pier] credential upgrade skipped:', error);
      });
    return () => {
      cancelled = true;
    };
  }, [accessQuery.data?.isAdmin, api]);

  // Prefetch /api/plugins as soon as /api/devices confirms this is not a
  // collector node (collector nodes must never fetch or mount plugins).
  useEffect(() => {
    if (!confirmedNonNode) return;
    void cache.prefetchQuery({
      queryKey: ['plugins'],
      queryFn: ({ signal }) => api.plugins({ signal }),
      staleTime: 60_000,
      retry: false,
    });
  }, [api, cache, confirmedNonNode]);

  const identitySettled =
    !authUnauthorized && (roleSettled || (!devicesQuery.isPending && !accessQuery.isPending));
  const resolvedAccountScope = identitySettled
    ? resolveAuthenticatedDraftScope({
        access: accessQuery.data,
        workspaceId: devicesQuery.data?.id,
        unverifiedScopeId,
      })
    : undefined;
  const scopeTransition =
    resolvedAccountScope !== undefined
      ? selectActiveWorkspaceScope({
          currentMountedScope: mountedScopeRef.current,
          resolvedScope: resolvedAccountScope,
          hasUnsavedEphemeralDrafts: hasUnsavedEphemeralDrafts(mountedScopeRef.current),
        })
      : undefined;
  const deferredScope = scopeTransition?.deferredScope;

  useEffect(() => {
    if (!authUnauthorized && !isNodeRole) return;
    void cache.cancelQueries({ queryKey: pierKeys.catalog });
    void cache.cancelQueries({ queryKey: ['attention-dismissals'] });
    void cache.cancelQueries({ queryKey: ['plugins'] });
    if (authUnauthorized) {
      cache.removeQueries({ queryKey: pierKeys.catalog });
      cache.removeQueries({ queryKey: ['attention-dismissals'] });
      cache.removeQueries({ queryKey: ['plugins'] });
      mountedScopeRef.current = undefined;
      const token = readToken();
      if (token) forgetPasswordSession(token);
    }
  }, [authUnauthorized, isNodeRole, cache]);

  useEffect(() => {
    if (!deferredScope) return;
    if (!hasUnsavedEphemeralDrafts(mountedScopeRef.current)) {
      bumpEphemeralCheck((n) => n + 1);
      return;
    }
    return defaultDraftStore.subscribeEphemeralChange(() => {
      if (!hasUnsavedEphemeralDrafts(mountedScopeRef.current)) {
        bumpEphemeralCheck((n) => n + 1);
      }
    });
  }, [deferredScope]);

  if (authUnauthorized) {
    return <AccessGate message="当前标签页的授权已失效。" onGranted={onGranted} />;
  }

  if (pairRequest) {
    return (
      <Suspense fallback={<BootSkeleton />}>
        <PairConfirmView
          key={pairRequestKey}
          api={api}
          request={pairRequest}
          theme={theme}
          onToggleTheme={onToggleTheme}
          onDone={() => {
            void Promise.all([
              cache.invalidateQueries({ queryKey: ['devices'] }),
              cache.invalidateQueries({ queryKey: pierKeys.catalog }),
            ]);
            onClosePairRequest();
          }}
        />
      </Suspense>
    );
  }

  if (!scopeTransition) {
    return <BootSkeleton />;
  }

  const draftAccountScope = scopeTransition.activeScope;
  setDraftAccountScope(draftAccountScope);

  if (devicesQuery.data?.role === 'node') {
    mountedScopeRef.current = undefined;
    return (
      <Suspense fallback={<BootSkeleton />}>
        <NodeRedirectView
          api={api}
          workspace={devicesQuery.data}
          theme={theme}
          onToggleTheme={onToggleTheme}
          onLeftWorkspace={() => {
            void Promise.all([
              cache.invalidateQueries({ queryKey: ['devices'] }),
              cache.invalidateQueries({ queryKey: ['new-session-devices'] }),
              cache.invalidateQueries({ queryKey: pierKeys.catalog }),
            ]);
          }}
        />
      </Suspense>
    );
  }

  mountedScopeRef.current = draftAccountScope;

  return (
    <Workspace
      key={draftAccountScope}
      api={api}
      onGranted={onGranted}
      onLoggedOut={onLoggedOut}
      theme={theme}
      onToggleTheme={onToggleTheme}
    />
  );
}
