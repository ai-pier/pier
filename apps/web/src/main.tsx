import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { useVisualViewport } from './useVisualViewport.ts';
import { pierKeys } from './pier-cache.ts';
import { AccessGate } from './AccessGate.tsx';
import { NodeRedirectView } from './NodeRedirectView.tsx';
import { SharedSessionPage } from './SharedSessionPage.tsx';
import { LocaleProvider, useLocale } from './i18n.tsx';
import { ConfirmDialogProvider } from './ConfirmDialog.tsx';
import { demoScenarioOptions, type DemoScenarioId } from './demo-scenarios.ts';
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

function AuthenticatedWorkspace({
  api,
  onGranted,
  theme,
  onToggleTheme,
}: {
  api: PierClient;
  onGranted(token: string): void;
  theme: ThemeMode;
  onToggleTheme(): void;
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
    retry: false,
  });
  const accessQuery = useQuery({
    queryKey: ['access'],
    queryFn: ({ signal }) => api.access({ signal }),
    retry: false,
    refetchOnWindowFocus: (query) => query.state.status === 'error',
    refetchOnReconnect: (query) => query.state.status === 'error',
  });

  const authUnauthorized =
    (devicesQuery.error instanceof PierClientError && devicesQuery.error.status === 401) ||
    (accessQuery.error instanceof PierClientError && accessQuery.error.status === 401);

  if (!roleSettled && !devicesQuery.isPending && !accessQuery.isPending) {
    setRoleSettled(true);
  }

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
    if (authUnauthorized) {
      mountedScopeRef.current = undefined;
      const token = readToken();
      if (token) forgetPasswordSession(token);
    }
  }, [authUnauthorized]);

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

  if (!scopeTransition) {
    return <div className="node-redirect-shell" aria-busy="true" />;
  }

  const draftAccountScope = scopeTransition.activeScope;
  setDraftAccountScope(draftAccountScope);

  if (devicesQuery.data?.role === 'node') {
    mountedScopeRef.current = undefined;
    return (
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
  const [access, setAccess] = useState<{ token?: string; opening?: boolean; message?: string }>(
    () => ({
      token: readToken(),
      opening: new URLSearchParams(location.hash.slice(1)).has('invite'),
    }),
  );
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
  if (shareId) return <SharedSessionPage key={shareId} shareId={shareId} />;
  return connection ? (
    <QueryClientProvider key={token} client={connection.queries}>
      <AuthenticatedWorkspace
        api={connection.api}
        onGranted={grantAccess}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
    </QueryClientProvider>
  ) : (
    <AccessGate message={access.message} opening={access.opening} onGranted={grantAccess} />
  );
}

const root = createRoot(document.getElementById('root')!);
if (
  isStandaloneShowcase() ||
  location.pathname === '/examples/' ||
  location.pathname === '/examples/index.html'
) {
  const { createExampleSource } = await import('./examples-source.ts');
  function DemoWorkspaceInner() {
    useVisualViewport();
    const { locale } = useLocale();
    const { theme, toggle: toggleTheme } = useTheme();
    const [scenario] = useState<DemoScenarioId>(() => {
      const params = new URLSearchParams(location.search);
      const id = params.get('scenario') ?? params.get('view');
      return demoScenarioOptions.find((item) => item.id === id)?.id ?? 'context';
    });
    const demo = useMemo(() => createExampleSource(scenario, locale), [scenario, locale]);
    const queries = useMemo(
      () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 1500 } } }),
      [demo],
    );
    useEffect(() => demo.close, [demo]);
    return (
      <QueryClientProvider key={`${scenario}:${locale}`} client={queries}>
        <Workspace
          api={demo.client}
          onGranted={() => {}}
          theme={theme}
          onToggleTheme={toggleTheme}
          demo={demo}
        />
      </QueryClientProvider>
    );
  }
  function DemoWorkspace() {
    return (
      <LocaleProvider>
        <ConfirmDialogProvider>
          <DemoWorkspaceInner />
        </ConfirmDialogProvider>
      </LocaleProvider>
    );
  }
  root.render(<DemoWorkspace />);
} else {
  root.render(
    <LocaleProvider syncTitle={false}>
      <ConfirmDialogProvider>
        <App />
      </ConfirmDialogProvider>
    </LocaleProvider>,
  );
}
