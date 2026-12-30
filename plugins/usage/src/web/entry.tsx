import { PierSessionQuotaBadge } from '../ui/PierSessionQuotaBadge.tsx';
import { createRoot } from 'react-dom/client';
import type {
  PierSidePaneContext,
  PierWebPluginHost,
  PierWebSlotContexts,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import { PierUsageBadge } from '../ui/PierUsageBadge.tsx';
import { PierUsageDashboard } from '../ui/PierUsageDashboard.tsx';
import { PierUsageSessionPane } from '../ui/PierUsageSessionPane.tsx';

function detectInitialLocale(): 'zh' | 'en' {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement.lang || '';
    if (/^en\b/i.test(lang)) return 'en';
    if (/^zh\b/i.test(lang)) return 'zh';
  }
  return 'zh';
}

export function register(host: PierWebPluginHost) {
  const initialLocale = detectInitialLocale();
  const hostClient = {
    requestJson: <T,>(path: string, init?: RequestInit) => host.request<T>(path, init),
  };

  // 1. Primary navigation full-screen workspace dashboard view (grouped in secondary "More" menu)
  const unregisterView = host.registerWorkspaceView({
    id: 'dashboard',
    title: { zh: '用量 & 额度', en: 'Usage & quota' },
    description: { zh: '多通道 Token 用量看板', en: 'Multi-channel token usage dashboard' },
    icon: 'barChart',
    order: 30,
    placement: 'secondary',
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier usage dashboard render failed'),
      });
      const render = (ctx: PierWorkspaceViewContext) => {
        root.render(
          <PierUsageDashboard
            client={ctx.client}
            locale={ctx.locale}
            theme={ctx.theme}
            onSelectSession={(sessionId) => ctx.selectSession(sessionId)}
          />,
        );
      };
      render(initialCtx);
      return {
        update(nextCtx) {
          render(nextCtx);
        },
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  // 2. Right workbench quick side pane tab (launched via the session header token pill without duplicating header triggers)
  const unregisterSidePane = host.registerSidePaneTab({
    id: 'usage',
    title: initialLocale === 'en' ? 'Usage' : '用量',
    icon: 'activity',
    order: 30,
    keepMounted: false,
    isVisible() {
      return false;
    },
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier usage sidepane render failed'),
      });
      const render = (ctx: PierSidePaneContext) => {
        root.render(
          <PierUsageSessionPane
            client={ctx.client}
            sessionId={ctx.sessionId}
            showTitle={false}
            locale={ctx.locale}
            theme={ctx.theme}
            onOpenDashboard={() => host.openWorkspaceView('dashboard')}
          />,
        );
      };
      render(initialCtx);
      return {
        update(nextCtx) {
          render(nextCtx);
        },
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  // 3. Lightweight session header token pill -> opens right side pane
  const unregisterBadge = host.registerSlot('session.header.actions', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier usage badge render failed'),
    });
    const RUNNING_REFRESH_COOLDOWN_MS = 15_000;
    let lastSessionId = '';
    let lastActivityState = '';
    let lastUpdatedAt = '';
    let lastRefreshAt = 0;
    let refreshSeq = 0;
    const resolveRefreshKey = (ctx: PierWebSlotContexts['session.header.actions']): string => {
      const { id, updatedAt, activity } = ctx.session;
      const state = activity?.state ?? 'unknown';
      const now = Date.now();
      const isWorking =
        state === 'running' || state === 'waiting-input' || state === 'waiting-approval';
      if (id !== lastSessionId) {
        lastSessionId = id;
        lastActivityState = state;
        lastUpdatedAt = updatedAt;
        lastRefreshAt = now;
        refreshSeq += 1;
      } else if (state !== lastActivityState && !isWorking) {
        lastActivityState = state;
        lastUpdatedAt = updatedAt;
        lastRefreshAt = now;
        refreshSeq += 1;
      } else if (updatedAt !== lastUpdatedAt) {
        lastActivityState = state;
        if (!isWorking || now - lastRefreshAt >= RUNNING_REFRESH_COOLDOWN_MS) {
          lastUpdatedAt = updatedAt;
          lastRefreshAt = now;
          refreshSeq += 1;
        }
      } else {
        lastActivityState = state;
      }
      return `${id}:${refreshSeq}`;
    };
    const render = (ctx: PierWebSlotContexts['session.header.actions']) => {
      const refreshKey = resolveRefreshKey(ctx);
      root.render(
        <>
          <PierSessionQuotaBadge
            client={hostClient}
            sessionId={ctx.session.id}
            locale={ctx.isEn ? 'en' : 'zh'}
            refreshKey={refreshKey}
          />
          <PierUsageBadge
            client={hostClient}
            sessionId={ctx.session.id}
            locale={ctx.isEn ? 'en' : 'zh'}
            refreshKey={refreshKey}
            onClick={() => host.openSidePaneTab('usage')}
          />
        </>,
      );
    };
    render(initialCtx);
    return {
      update(nextCtx) {
        render(nextCtx);
      },
      dispose() {
        queueMicrotask(() => root.unmount());
      },
    };
  });

  return () => {
    unregisterBadge();
    unregisterSidePane();
    unregisterView();
  };
}
