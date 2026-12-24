import { createRoot } from 'react-dom/client';
import type {
  PierWebPluginHost,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import { WorldView } from './WorldView.tsx';

function computeSyncToken(state: PierWebState): string {
  const rev = state.catalogRevision ?? 0;
  const manual = state.manualRefreshEpoch ?? 0;
  let running = 0;
  let attention = 0;
  let failed = 0;
  let latest = '';
  for (const s of state.sessions) {
    if (s.activity.state === 'running') running += 1;
    else if (s.activity.state === 'waiting-approval' || s.activity.state === 'waiting-input') {
      attention += 1;
    } else if (s.activity.state === 'failed') failed += 1;
    if (s.updatedAt > latest) latest = s.updatedAt;
  }
  return `${rev}:${manual}:${state.sessions.length}:${running}:${attention}:${failed}:${latest}`;
}

export function register(host: PierWebPluginHost) {
  const unregisterView = host.registerWorkspaceView({
    id: 'world',
    title: { zh: '像素世界', en: 'Pier World' },
    description: {
      zh: '2.5D 像素赛博工坊 / 田园咖啡馆实时模拟世界',
      en: 'Gamified 2.5D pixel simulation (Cyber Foundry & Sunny Cafe skins)',
    },
    icon: 'sparkles',
    order: 85,
    placement: 'secondary',
    keepMounted: false,
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier World view render failed'),
      });
      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let syncToken = computeSyncToken(host.getState());

      const render = () => {
        root.render(
          <WorldView
            client={currentCtx.client}
            locale={currentCtx.locale}
            theme={currentCtx.theme}
            isActive={currentCtx.isActive}
            syncToken={syncToken}
            onSelectSession={(sessionId) => currentCtx.selectSession(sessionId)}
          />,
        );
      };

      const unsubscribe = host.subscribe(() => {
        if (!currentCtx.isActive) return;
        const nextToken = computeSyncToken(host.getState());
        if (nextToken === syncToken) return;
        syncToken = nextToken;
        render();
      });

      render();

      return {
        update(nextCtx) {
          currentCtx = nextCtx;
          syncToken = computeSyncToken(host.getState());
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
    id: 'open-pier-world',
    title: 'Pier World / 像素世界',
    subtitle: 'Open gamified 2.5D Cyber Foundry & Sunny Cafe world view',
    group: 'Plugins',
    run: () => host.openWorkspaceView('world'),
  });

  return () => {
    unregisterCommand();
    unregisterView();
  };
}
