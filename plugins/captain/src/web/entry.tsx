import { createRoot } from 'react-dom/client';
import type {
  PierWebPluginHost,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import type { CaptainBootstrapResponse } from '../model.ts';
import { CaptainView } from './CaptainView.tsx';
import { transformCaptainBubble } from './dock-state.ts';

export { transformCaptainBubble };

function runtimeSignature(state: PierWebState): string {
  const runtimes = state.runtimes
    .map((rt) => `${rt.id}:${rt.canCreate ? '1' : '0'}:${rt.label ?? ''}`)
    .join('|');
  return `${state.principalRole ?? ''}\0${runtimes}`;
}

export function register(host: PierWebPluginHost): () => void {
  let pendingCount = 0;
  let visibleViewCount = 0;
  let badgeSeq = 0;
  let badgeTimer: ReturnType<typeof setTimeout> | undefined;

  const updateBadge = (next: number) => {
    const safe = Number.isFinite(next) && next > 0 ? Math.trunc(next) : 0;
    if (safe !== pendingCount) {
      pendingCount = safe;
      host.invalidate();
    }
  };

  const fetchBadgeFromBootstrap = () => {
    if (visibleViewCount > 0) return;
    const seq = ++badgeSeq;
    void host
      .request<CaptainBootstrapResponse>('/api/plugins/captain/bootstrap')
      .then((snap) => {
        if (seq !== badgeSeq || visibleViewCount > 0) return;
        updateBadge(snap.decisions.length);
      })
      .catch((err) => {
        if (seq !== badgeSeq) return;
        console.warn(
          '[pier.captain] Initial bootstrap badge fetch failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
  };

  const scheduleBadgeRefresh = () => {
    if (visibleViewCount > 0) return;
    if (badgeTimer !== undefined) clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => {
      badgeTimer = undefined;
      fetchBadgeFromBootstrap();
    }, 150);
  };

  fetchBadgeFromBootstrap();

  const unsubEvents =
    host.onPluginEvent?.('*', (event) => {
      if (event.type === 'plugin.captain.inbox.updated') {
        scheduleBadgeRefresh();
      }
    }) ??
    host.onEvent?.((event) => {
      if (event.type === 'plugin.captain.inbox.updated') {
        scheduleBadgeRefresh();
      }
    });

  const unregisterBubbleTransformer = host.registerBubbleTransformer(transformCaptainBubble);

  const unregisterView = host.registerWorkspaceView({
    id: 'captain',
    title: { zh: '船长', en: 'Captain' },
    description: {
      zh: '单入口船长对话与输入框顶部待拍板 Dock',
      en: 'Single-entry Captain conversation and composer-top decision dock',
    },
    icon: 'compass',
    order: 15,
    placement: 'primary',
    getBadgeCount: () => (pendingCount > 0 ? pendingCount : undefined),
    mount(container: HTMLElement, initialCtx: PierWorkspaceViewContext) {
      const root = createRoot(container, {
        onUncaughtError: (error) => {
          console.error('[pier.captain] View render error:', error);
        },
      });

      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let currentState: PierWebState = host.getState();
      let lastSig = runtimeSignature(currentState);
      let viewVisible = host.viewVisible ?? initialCtx.isActive;
      let disposed = false;

      if (viewVisible) {
        visibleViewCount += 1;
        badgeSeq += 1;
        if (badgeTimer !== undefined) {
          clearTimeout(badgeTimer);
          badgeTimer = undefined;
        }
      }

      const setViewVisible = (nextVisible: boolean) => {
        if (nextVisible === viewVisible) return;
        viewVisible = nextVisible;
        if (nextVisible) {
          visibleViewCount += 1;
          badgeSeq += 1;
          if (badgeTimer !== undefined) {
            clearTimeout(badgeTimer);
            badgeTimer = undefined;
          }
        } else {
          visibleViewCount = Math.max(0, visibleViewCount - 1);
        }
        render();
      };

      const stablePreview = (sessionId: string) => {
        if (currentCtx.previewSession) {
          currentCtx.previewSession(sessionId);
        } else if (host.previewSession) {
          host.previewSession(sessionId);
        }
      };

      const hasHostPreview = Boolean(initialCtx.previewSession ?? host.previewSession);
      const hasMountHostSession = typeof host.mountHostSession === 'function';
      const stableMountHostSession: PierWebPluginHost['mountHostSession'] = hasMountHostSession
        ? (options) => {
            const mount = host.mountHostSession;
            if (!mount) {
              throw new Error('Host mountHostSession is unavailable');
            }
            return mount(options);
          }
        : undefined;
      const stableRefreshCatalog = () => host.refreshCatalog();

      const render = () => {
        if (disposed) return;
        root.render(
          <CaptainView
            client={currentCtx.client}
            locale={currentCtx.locale}
            theme={currentCtx.theme}
            visible={viewVisible}
            runtimes={currentState.runtimes}
            principalRole={currentState.principalRole}
            mountHostSession={stableMountHostSession}
            onPreviewSession={hasHostPreview ? stablePreview : undefined}
            onRefreshCatalog={stableRefreshCatalog}
            pushOverlayLayer={currentCtx.pushOverlayLayer}
            onEvent={currentCtx.onEvent ?? host.onEvent}
            onPluginEvent={currentCtx.onPluginEvent ?? host.onPluginEvent}
            onPendingCountChange={updateBadge}
          />,
        );
      };

      const unsubVisibility = host.onViewVisibilityChange?.((nextVisible) => {
        setViewVisible(nextVisible);
      });

      // Only re-render when runtimes or principalRole change — never on full-session catalog churn.
      const unsubHost = host.subscribe(() => {
        const nextState = host.getState();
        const nextSig = runtimeSignature(nextState);
        if (nextSig === lastSig) return;
        lastSig = nextSig;
        currentState = nextState;
        if (viewVisible) render();
      });

      render();

      return {
        update(nextCtx: PierWorkspaceViewContext) {
          currentCtx = nextCtx;
          const nextState = host.getState();
          lastSig = runtimeSignature(nextState);
          currentState = nextState;
          if (!host.onViewVisibilityChange && nextCtx.isActive !== viewVisible) {
            setViewVisible(nextCtx.isActive);
            return;
          }
          render();
        },
        dispose() {
          disposed = true;
          if (viewVisible) {
            viewVisible = false;
            visibleViewCount = Math.max(0, visibleViewCount - 1);
          }
          unsubVisibility?.();
          unsubHost();
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  const unregisterCommand = host.registerCommand({
    id: 'open-captain',
    title: 'Captain / 船长',
    subtitle: 'Open Captain workspace view',
    group: 'Plugins',
    run: () => host.openWorkspaceView('captain'),
  });

  return () => {
    if (badgeTimer !== undefined) clearTimeout(badgeTimer);
    unsubEvents?.();
    unregisterBubbleTransformer();
    unregisterCommand();
    unregisterView();
  };
}

export default register;
