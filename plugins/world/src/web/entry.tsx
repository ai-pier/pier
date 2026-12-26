import { createRoot } from 'react-dom/client';
import type { PierEvent } from '@ai-pier/core';
import type {
  PierWebPluginHost,
  PierWebSdkClient,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import { PierClient } from '@ai-pier/sdk';
import { WorldView } from './WorldView.tsx';

// Single legacy-host compatibility boundary for hosts prior to `ctx.createSdkClient()`.
// Remove once all running hub hosts expose `PierWorkspaceViewContext.createSdkClient`.
function createLegacyFallbackSdkClient(): PierWebSdkClient {
  const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
  let token: string | undefined;
  if (typeof window !== 'undefined') {
    try {
      token =
        window.sessionStorage.getItem('ai-pier.token') ||
        window.localStorage.getItem('ai-pier.password-session') ||
        undefined;
    } catch {
      token = undefined;
    }
  }
  return new PierClient({
    baseUrl,
    ...(token && { token }),
    fetch: (input, init) => fetch(input, { ...init, credentials: 'include' }),
  });
}

function computeSyncToken(state: PierWebState, eventSeq: number): string {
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
  return `${rev}:${manual}:${eventSeq}:${state.sessions.length}:${running}:${attention}:${failed}:${latest}`;
}

function isWorldRelevantEvent(event: PierEvent): boolean {
  switch (event.type) {
    case 'turn.completed':
    case 'turn.failed':
    case 'tool.started':
    case 'tool.updated':
    case 'session.activity':
    case 'session.updated':
    case 'session.discovered':
    case 'session.removed':
    case 'session.failed':
    case 'session.read_cursors.updated':
    case 'approval.requested':
    case 'approval.resolved':
      return true;
    default:
      return false;
  }
}

export function register(host: PierWebPluginHost) {
  const unregisterView = host.registerWorkspaceView({
    id: 'world',
    title: { zh: '像素世界', en: 'Pier World' },
    description: {
      zh: '2.5D 像素赛博工坊 / 田园咖啡馆 / 海上方舟实时模拟世界',
      en: 'Gamified 2.5D pixel simulation (Cyber Foundry, Sunny Cafe & Ocean Ark skins)',
    },
    icon: 'layers',
    order: 35,
    placement: 'primary',
    keepMounted: false,
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier World view render failed'),
      });
      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let eventSeq = 0;
      let syncToken = computeSyncToken(host.getState(), eventSeq);

      const render = () => {
        const openPlugins =
          currentCtx.openPlugins ??
          (currentCtx.openView ? () => currentCtx.openView!('plugins') : undefined) ??
          host.openPlugins ??
          (host.openView ? () => host.openView!('plugins') : undefined);
        root.render(
          <WorldView
            client={currentCtx.client}
            createSdkClient={currentCtx.createSdkClient ?? createLegacyFallbackSdkClient}
            pushOverlayLayer={currentCtx.pushOverlayLayer}
            openPlugins={openPlugins}
            navigateView={(viewId) => currentCtx.navigateView(viewId)}
            locale={currentCtx.locale}
            theme={currentCtx.theme}
            isActive={currentCtx.isActive}
            syncToken={syncToken}
            onSelectSession={(sessionId) =>
              currentCtx.selectSession(sessionId, { returnToCurrentView: true })
            }
          />,
        );
      };

      const unsubscribeState = host.subscribe(() => {
        if (!currentCtx.isActive) return;
        const nextToken = computeSyncToken(host.getState(), eventSeq);
        if (nextToken === syncToken) return;
        syncToken = nextToken;
        render();
      });

      const subscribeEvents = initialCtx.onEvent ?? host.onEvent;
      const unsubscribeEvents = subscribeEvents
        ? subscribeEvents((event) => {
            if (!currentCtx.isActive || !isWorldRelevantEvent(event)) return;
            eventSeq += 1;
            syncToken = computeSyncToken(host.getState(), eventSeq);
            render();
          })
        : () => undefined;

      render();

      return {
        update(nextCtx) {
          currentCtx = nextCtx;
          syncToken = computeSyncToken(host.getState(), eventSeq);
          render();
        },
        dispose() {
          unsubscribeEvents();
          unsubscribeState();
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  const unregisterCommand = host.registerCommand({
    id: 'open-pier-world',
    title: 'Pier World / 像素世界',
    subtitle: 'Open gamified 2.5D Cyber Foundry, Sunny Cafe & Ocean Ark world view',
    group: 'Plugins',
    run: () => host.openWorkspaceView('world'),
  });

  return () => {
    unregisterCommand();
    unregisterView();
  };
}
