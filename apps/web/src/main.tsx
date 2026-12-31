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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PierClient } from '@ai-pier/sdk';
import { useVisualViewport } from './useVisualViewport.ts';
import { AccessGate } from './AccessGate.tsx';
import { AppErrorBoundary } from './AppErrorBoundary.tsx';
import { AuthenticatedWorkspace } from './AuthenticatedWorkspace.tsx';
import { BootSkeleton } from './BootSkeleton.tsx';
import { clearAutoReloadLockOnBoot, lazyWithChunkRecovery } from './chunk-recovery.ts';
import { LocaleProvider } from './i18n.tsx';
import { ConfirmDialogProvider } from './ConfirmDialog.tsx';
import { useTheme } from './orchestration.ts';
import {
  clearAccessToken,
  isStandaloneShowcase,
  onNavigate,
  problem,
  readToken,
  redeemAccessLink,
  shareInUrl,
  storeToken,
  takeAccessLink,
  takeTokenFromHash,
} from './environment.ts';
import {
  authApiBaseUrl,
  broadcastAuthToken,
  createTokenRefreshHandler,
  refreshWebSession,
  subscribeAuthChannel,
} from './auth-session.ts';
import { BrandMark } from './AgentLogo.tsx';
import { getSharedRecoveryController } from './maintenance/recovery-controller.ts';
import { pushOverlayLayer } from './workspace/overlay-layer-stack.ts';
import { initPwaRuntime } from './pwa-install.ts';
import { consumePairConfirmFromHash, type ParsedPairConfirmRequest } from './pair-url.ts';

const SharedSessionPage = lazyWithChunkRecovery(() =>
  import('./SharedSessionPage.tsx').then((mod) => ({ default: mod.SharedSessionPage })),
);
const DemoWorkspaceEntry = lazyWithChunkRecovery(() =>
  import('./DemoWorkspaceEntry.tsx').then((mod) => ({ default: mod.DemoWorkspaceEntry })),
);

type AccessPhase = 'restoring' | 'authenticated' | 'gate' | 'reconnecting';

interface AccessState {
  readonly phase: AccessPhase;
  readonly authEpoch: number;
  readonly token?: string;
  readonly opening?: boolean;
  readonly message?: string;
  readonly maintenance?: boolean;
}

function createInitialAccessState(): AccessState {
  if (new URLSearchParams(location.hash.slice(1)).has('invite')) {
    return { phase: 'gate', authEpoch: 0, opening: true };
  }
  const token = readToken();
  if (token) {
    return { phase: 'authenticated', authEpoch: 1, token };
  }
  return { phase: 'restoring', authEpoch: 0 };
}

function AuthReconnectingGate({
  maintenance,
  message,
  onRetry,
}: {
  maintenance?: boolean;
  message?: string;
  onRetry(): void;
}) {
  return (
    <div className="gate-shell" data-testid="auth-reconnecting-gate">
      <main className="gate">
        <div className="gate-brand">
          <BrandMark size={34} />
          <div className="gate-brand-meta">
            <strong lang="en">AI Pier</strong>
            <small>开放的多设备 Agent 指挥作战底座</small>
          </div>
        </div>
        <h1>{maintenance ? '服务升级重启中' : '正在重新连接工作区'}</h1>
        <p role="status">
          {message ??
            (maintenance
              ? '服务正在完成升级或重启，就绪后将自动恢复登录态进入工作区。'
              : '网络连接暂时中断，恢复后将自动重连，无需重新登录。')}
        </p>
        <div className="gate-actions">
          <button type="button" className="gate-confirm" onClick={onRetry}>
            立即重试
          </button>
        </div>
      </main>
    </div>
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
  const [access, setAccess] = useState<AccessState>(createInitialAccessState);
  const apiRef = useRef<PierClient | null>(null);
  const initialConnectionTokenRef = useRef<string | undefined>(access.token);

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
      } catch (error) {
        console.debug('[ai-pier] pair hash cleanup fallback:', error);
        location.hash = '';
      }
    }
  }, []);
  const grantAccess = useCallback((token: string) => {
    storeToken(token);
    broadcastAuthToken(token);
    initialConnectionTokenRef.current = token;
    setAccess((prev) => ({
      phase: 'authenticated',
      authEpoch: prev.authEpoch + 1,
      token,
    }));
  }, []);
  const handleLoggedOut = useCallback(() => {
    clearAccessToken();
    initialConnectionTokenRef.current = undefined;
    setAccess((prev) => ({
      phase: 'gate',
      authEpoch: prev.authEpoch + 1,
    }));
  }, []);
  useEffect(() => {
    if (shareId) return;
    return subscribeAuthChannel({
      onToken(nextToken) {
        storeToken(nextToken);
        if (apiRef.current) {
          apiRef.current.setToken(nextToken);
        } else {
          initialConnectionTokenRef.current = nextToken;
          setAccess((prev) =>
            prev.phase === 'authenticated'
              ? prev
              : { phase: 'authenticated', authEpoch: prev.authEpoch + 1, token: nextToken },
          );
        }
      },
      onLogout() {
        clearAccessToken();
        initialConnectionTokenRef.current = undefined;
        setAccess((prev) => ({
          phase: 'gate',
          authEpoch: prev.authEpoch + 1,
        }));
      },
    });
  }, [shareId]);
  useEffect(() => {
    if (shareId) return;
    let current: AbortController | undefined;
    function syncAccess() {
      if (shareInUrl()) return;
      const invite = takeAccessLink();
      if (invite === undefined) {
        const supplied = takeTokenFromHash();
        if (supplied !== undefined && !current) {
          initialConnectionTokenRef.current = supplied;
          setAccess((prev) => ({
            phase: 'authenticated',
            authEpoch: prev.authEpoch + 1,
            token: supplied,
          }));
        }
        return;
      }
      current?.abort();
      const request = new AbortController();
      current = request;
      setAccess((prev) => ({ phase: 'gate', authEpoch: prev.authEpoch, opening: true }));
      void redeemAccessLink(invite, request.signal)
        .then((token) => {
          if (request.signal.aborted) return;
          current = undefined;
          grantAccess(token);
        })
        .catch((error: unknown) => {
          if (request.signal.aborted) return;
          current = undefined;
          setAccess((prev) => ({
            phase: 'gate',
            authEpoch: prev.authEpoch,
            message: problem(error),
          }));
        });
    }
    const unsubscribe = onNavigate(syncAccess);
    syncAccess();
    return () => {
      current?.abort();
      unsubscribe();
    };
  }, [grantAccess, shareId]);

  // Cold-start single-flight session refresh: restores access via HttpOnly pier_refresh cookie
  // (or performs a one-time seamless migration of legacy localStorage credentials).
  useEffect(() => {
    if (shareId || access.phase !== 'restoring') return;
    const controller = new AbortController();
    void refreshWebSession({ allowLegacyMigration: true, signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.status === 'ok') {
          initialConnectionTokenRef.current = result.token;
          setAccess((prev) => ({
            phase: 'authenticated',
            authEpoch: prev.authEpoch + 1,
            token: result.token,
          }));
          return;
        }
        if (result.status === 'unauthorized') {
          setAccess((prev) => ({
            phase: 'gate',
            authEpoch: prev.authEpoch,
            ...(result.message && result.httpStatus && result.httpStatus !== 401
              ? { message: result.message }
              : {}),
          }));
          return;
        }
        setAccess((prev) => ({
          phase: 'reconnecting',
          authEpoch: prev.authEpoch,
          maintenance: result.maintenance,
          message: result.message,
        }));
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setAccess((prev) => ({
          phase: 'reconnecting',
          authEpoch: prev.authEpoch,
          maintenance: false,
          message: problem(error),
        }));
      });
    return () => controller.abort();
  }, [access.phase, shareId]);

  // During 503 maintenance or offline cold start, wait on /readyz and retry refresh automatically
  // without ever clearing credentials or falling back to AccessGate.
  useEffect(() => {
    if (shareId || access.phase !== 'reconnecting') return;
    const controller = new AbortController();
    const recovery = getSharedRecoveryController();
    void recovery
      .waitForReady({
        reason: access.maintenance ? 'maintenance' : 'network',
        deadlineMs: 10 * 60 * 1000,
        signal: controller.signal,
      })
      .then((outcome) => {
        if (controller.signal.aborted) return;
        if (outcome.status === 'recovered') {
          setAccess((prev) => ({
            phase: 'restoring',
            authEpoch: prev.authEpoch,
          }));
        } else if (outcome.status === 'unauthorized') {
          setAccess((prev) => ({
            phase: 'gate',
            authEpoch: prev.authEpoch,
          }));
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          console.debug('[ai-pier] auth recovery wait interrupted:', error);
        }
      });
    return () => controller.abort();
  }, [access.maintenance, access.phase, shareId]);

  const authEpochKey = !shareId && access.phase === 'authenticated' ? access.authEpoch : 0;
  const connection = useMemo(() => {
    if (!authEpochKey) {
      apiRef.current = null;
      return null;
    }
    const token = initialConnectionTokenRef.current ?? readToken() ?? '';
    if (!token) {
      apiRef.current = null;
      return null;
    }
    const onTokenExpired = createTokenRefreshHandler(() => {
      clearAccessToken();
      initialConnectionTokenRef.current = undefined;
      setAccess((prev) =>
        prev.authEpoch === authEpochKey
          ? {
              phase: 'gate',
              authEpoch: prev.authEpoch + 1,
              message: '当前标签页的授权已失效。',
            }
          : prev,
      );
    });
    const api = new PierClient({
      baseUrl: authApiBaseUrl(),
      token,
      onTokenExpired,
    });
    apiRef.current = api;
    return {
      api,
      queries: new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: 1500 },
          mutations: { retry: false, networkMode: 'always' },
        },
      }),
    };
  }, [authEpochKey]);
  if (shareId) {
    return (
      <Suspense fallback={<BootSkeleton />}>
        <SharedSessionPage key={shareId} shareId={shareId} />
      </Suspense>
    );
  }
  if (access.phase === 'restoring') {
    return <BootSkeleton />;
  }
  if (access.phase === 'reconnecting') {
    return (
      <AuthReconnectingGate
        maintenance={access.maintenance}
        message={access.message}
        onRetry={() => {
          getSharedRecoveryController().wakeNow();
          setAccess((prev) => ({ phase: 'restoring', authEpoch: prev.authEpoch }));
        }}
      />
    );
  }
  return connection ? (
    <QueryClientProvider key={authEpochKey} client={connection.queries}>
      <AuthenticatedWorkspace
        api={connection.api}
        onGranted={grantAccess}
        onLoggedOut={handleLoggedOut}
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
