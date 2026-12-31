import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { seedWorkspaceAccess } from '@ai-pier/react/shell';
import { useVisualViewport } from './useVisualViewport.ts';
import { pierKeys } from './pier-cache.ts';
import { AccessGate } from './AccessGate.tsx';
import { AppErrorBoundary } from './AppErrorBoundary.tsx';
import { BootSkeleton } from './BootSkeleton.tsx';
import { clearAutoReloadLockOnBoot, lazyWithChunkRecovery } from './chunk-recovery.ts';
import { LocaleProvider } from './i18n.tsx';
import { ConfirmDialogProvider } from './ConfirmDialog.tsx';
import { useTheme, type ThemeMode } from './orchestration.ts';
import {
  defaultDraftStore,
  hasUnsavedEphemeralDrafts,
  isStandaloneShowcase,
  onNavigate,
  problem,
  readToken,
  redeemAccessLink,
  resolveAuthenticatedDraftScope,
  selectActiveWorkspaceScope,
  setDraftAccountScope,
  shareInUrl,
  storeToken,
  takeAccessLink,
  forgetPasswordSession,
} from './environment.ts';
import { Workspace } from './Workspace.tsx';
import {
  ATTENTION_DISMISSALS_QUERY_KEY,
  fetchAttentionDismissalsSnapshot,
} from './useAttentionDismissals.ts';
import { pushOverlayLayer } from './workspace/overlay-layer-stack.ts';
import { initPwaRuntime } from './pwa-install.ts';
import { consumePairConfirmFromHash, type ParsedPairConfirmRequest } from './pair-url.ts';

const NodeRedirectView = lazyWithChunkRecovery(() =>
  import('./NodeRedirectView.tsx').then((mod) => ({ default: mod.NodeRedirectView })),
);
const PairConfirmView = lazyWithChunkRecovery(() =>
  import('./PairConfirmView.tsx').then((mod) => ({ default: mod.PairConfirmView })),
);
const SharedSessionPage = lazyWithChunkRecovery(() =>
  import('./SharedSessionPage.tsx').then((mod) => ({ default: mod.SharedSessionPage })),
);
const DemoWorkspaceEntry = lazyWithChunkRecovery(() =>
  import('./DemoWorkspaceEntry.tsx').then((mod) => ({ default: mod.DemoWorkspaceEntry })),
);

function AuthenticatedWorkspace({
  api,
  onGranted,
  theme,
  onToggleTheme,
  pairRequest,
  pairRequestKey,
  onClosePairRequest,
}: {
  api: PierClient;
  onGranted(token: string): void;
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
      theme={theme}
      onToggleTheme={onToggleTheme}
    />
  );
}

function App() {
  useVisualViewport();
  const { theme, toggle: toggleTheme } = useTheme();
  const shareId = useSyncExternalStore(onNavigate, shareInUrl);
  const [pairState, setPairState] = useState<{
    request: ParsedPairConfirmRequest | null;
    key: number;
  }>(() => ({
    request: consumePairConfirmFromHash(),
    key: 1,
  }));
  const [access, setAccess] = useState<{ token?: string; opening?: boolean; message?: string }>(
    () => ({
      token: readToken(),
      opening: new URLSearchParams(location.hash.slice(1)).has('invite'),
    }),
  );
  useEffect(() => {
    const onHash = () => {
      const next = consumePairConfirmFromHash();
      if (next) setPairState((prev) => ({ request: next, key: prev.key + 1 }));
    };
    return onNavigate(onHash);
  }, []);
  const closePairRequest = useCallback(() => {
    setPairState((prev) => ({ request: null, key: prev.key + 1 }));
    if (location.hash.startsWith('#/pair')) {
      try {
        const cleanUrl = new URL(location.href);
        cleanUrl.hash = '';
        history.replaceState(history.state, '', cleanUrl);
      } catch {
        location.hash = '';
      }
    }
  }, []);
  const grantAccess = useCallback((token: string) => {
    storeToken(token);
    setAccess({ token });
  }, []);
  useEffect(() => {
    if (shareId) return;
    let current: AbortController | undefined;
    function syncAccess() {
      if (shareInUrl()) return;
      const invite = takeAccessLink();
      if (invite === undefined) {
        if (!current) setAccess({ token: readToken() });
        return;
      }
      current?.abort();
      const request = new AbortController();
      current = request;
      setAccess({ opening: true });
      void redeemAccessLink(invite, request.signal)
        .then((token) => {
          if (request.signal.aborted) return;
          current = undefined;
          grantAccess(token);
        })
        .catch((error: unknown) => {
          if (request.signal.aborted) return;
          current = undefined;
          setAccess({ message: problem(error) });
        });
    }
    const unsubscribe = onNavigate(syncAccess);
    syncAccess();
    return () => {
      current?.abort();
      unsubscribe();
    };
  }, [grantAccess, shareId]);
  const { token } = access;
  const connection = useMemo(() => {
    if (shareId || !token) return null;
    return {
      api: new PierClient({ token }),
      queries: new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: 1500 },
          mutations: { retry: false, networkMode: 'always' },
        },
      }),
    };
  }, [shareId, token]);
  if (shareId) {
    return (
      <Suspense fallback={<BootSkeleton />}>
        <SharedSessionPage key={shareId} shareId={shareId} />
      </Suspense>
    );
  }
  return connection ? (
    <QueryClientProvider key={token} client={connection.queries}>
      <AuthenticatedWorkspace
        api={connection.api}
        onGranted={grantAccess}
        theme={theme}
        onToggleTheme={toggleTheme}
        pairRequest={pairState.request}
        pairRequestKey={pairState.key}
        onClosePairRequest={closePairRequest}
      />
    </QueryClientProvider>
  ) : (
    <AccessGate message={access.message} opening={access.opening} onGranted={grantAccess} />
  );
}

document.addEventListener('pier:select-open', (event) => {
  const { dismiss, signal } = (event as CustomEvent<{ dismiss: () => void; signal: AbortSignal }>)
    .detail;
  signal.addEventListener('abort', pushOverlayLayer(dismiss), { once: true });
});

clearAutoReloadLockOnBoot();
const root = createRoot(document.getElementById('root')!);
if (
  isStandaloneShowcase() ||
  location.pathname === '/examples/' ||
  location.pathname === '/examples/index.html'
) {
  root.render(
    <LocaleProvider>
      <AppErrorBoundary variant="fullscreen" section="demo-root">
        <ConfirmDialogProvider>
          <Suspense fallback={<BootSkeleton />}>
            <DemoWorkspaceEntry />
          </Suspense>
        </ConfirmDialogProvider>
      </AppErrorBoundary>
    </LocaleProvider>,
  );
} else {
  try {
    initPwaRuntime();
  } catch (error) {
    console.warn('[ai-pier] PWA runtime init skipped:', error);
  }
  root.render(
    <LocaleProvider syncTitle={false}>
      <AppErrorBoundary variant="fullscreen" section="root">
        <ConfirmDialogProvider>
          <App />
        </ConfirmDialogProvider>
      </AppErrorBoundary>
    </LocaleProvider>,
  );
}
