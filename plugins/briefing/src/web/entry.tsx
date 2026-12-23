import { createRoot } from 'react-dom/client';
import type {
  PierWebPluginHost,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import type { BriefingStatusSnapshot } from './types.ts';
import { BriefingView } from './BriefingView.tsx';

export function register(host: PierWebPluginHost) {
  let actionableCount = 0;
  let lastCatalogRevision: number | undefined;

  const updateBadge = (next: number) => {
    const safe = Number.isFinite(next) && next > 0 ? Math.trunc(next) : 0;
    if (safe !== actionableCount) {
      actionableCount = safe;
      host.invalidate();
    }
  };

  const pollBadge = () => {
    void host
      .request<BriefingStatusSnapshot>('/api/plugins/briefing/status')
      .then((snap) => updateBadge(snap.counts.actionable))
      .catch(() => undefined);
  };

  pollBadge();
  const unsubBadge = host.subscribe(() => {
    const rev = host.getState().catalogRevision;
    if (rev !== lastCatalogRevision) {
      lastCatalogRevision = rev;
      pollBadge();
    }
  });

  const unregisterView = host.registerWorkspaceView({
    id: 'briefing',
    title: { zh: '待我处理', en: 'Briefing' },
    description: {
      zh: '待我处理与全局总控',
      en: 'Needs-You queue & Global Coordinator',
    },
    icon: 'bell',
    order: 10,
    placement: 'primary',
    getBadgeCount: () => actionableCount,
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier briefing view render failed'),
      });
      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let currentState: PierWebState = host.getState();

      const render = () => {
        root.render(
          <BriefingView
            client={currentCtx.client}
            locale={currentCtx.locale}
            theme={currentCtx.theme}
            sessions={currentState.sessions}
            runtimes={currentState.runtimes}
            catalogRevision={currentState.catalogRevision}
            onSelectSession={(sessionId) => currentCtx.selectSession(sessionId)}
            onOpenSidePaneTab={(tabId) => currentCtx.openSidePaneTab(tabId)}
            onBadgeCountChange={updateBadge}
          />,
        );
      };

      const unsubscribe = host.subscribe(() => {
        currentState = host.getState();
        render();
      });

      render();

      return {
        update(nextCtx) {
          currentCtx = nextCtx;
          currentState = host.getState();
          render();
        },
        dispose() {
          unsubscribe();
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  const unregisterCommand = host.registerCommand({
    id: 'open-briefing',
    title: 'Briefing / 待我处理',
    subtitle: 'Open Needs-You queue and Global Coordinator panel',
    group: 'Plugins',
    run: () => host.openWorkspaceView('briefing'),
  });

  return () => {
    unsubBadge();
    unregisterCommand();
    unregisterView();
  };
}
