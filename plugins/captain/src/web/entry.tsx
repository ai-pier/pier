import { createRoot } from 'react-dom/client';
import type {
  BubblePresentation,
  PierWebPluginHost,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import type { CaptainStatusResponse } from '../model.ts';
import { CaptainView } from './CaptainView.tsx';
import {
  BubbleTransformer,
  UserBubbleMarkdown,
  type PierSessionEmbedClient,
} from './pier-react.ts';

const CAPTAIN_ENVELOPE_RE = /<pier-captain\b[^>]*>[\s\S]*?<\/pier-captain>/gi;

export function transformCaptainBubble(text: string): BubblePresentation {
  if (!/<pier-captain\b[^>]*>/i.test(text)) return { text };
  const cleaned = text.replace(CAPTAIN_ENVELOPE_RE, '').trim();
  return {
    text: cleaned,
    pills: [{ label: 'Captain', tone: 'muted' }],
  };
}

export function register(host: PierWebPluginHost): () => void {
  let pendingCount = 0;
  let activeViewCount = 0;
  let statusSeq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  const updateBadge = (next: number) => {
    const safe = Number.isFinite(next) && next > 0 ? Math.trunc(next) : 0;
    if (safe !== pendingCount) {
      pendingCount = safe;
      host.invalidate();
    }
  };

  const fetchBadgeStatus = () => {
    const seq = ++statusSeq;
    void host
      .request<CaptainStatusResponse>('/api/plugins/captain/status')
      .then((snap) => {
        if (seq !== statusSeq) return;
        updateBadge(snap.pendingCount);
      })
      .catch((err) => {
        if (seq !== statusSeq) return;
        console.warn(
          '[pier.captain] Background status fetch failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
  };

  const scheduleBadgeRefresh = () => {
    if (activeViewCount > 0) return;
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      fetchBadgeStatus();
    }, 150);
  };

  fetchBadgeStatus();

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
      zh: '单入口船长对话与外置待拍板态势栏',
      en: 'Single-entry Captain conversation and externalized decision inbox',
    },
    icon: 'compass',
    order: 15,
    placement: 'primary',
    getBadgeCount: () => (pendingCount > 0 ? pendingCount : undefined),
    mount(container: HTMLElement, initialCtx: PierWorkspaceViewContext) {
      activeViewCount += 1;
      const root = createRoot(container, {
        onUncaughtError: (error) => {
          console.error('[pier.captain] View render error:', error);
        },
      });

      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let currentState: PierWebState = host.getState();
      let disposed = false;

      const sdkClient = currentCtx.createSdkClient?.() as PierSessionEmbedClient | undefined;

      const stablePreview = (sessionId: string) => {
        if (currentCtx.previewSession) {
          currentCtx.previewSession(sessionId);
        } else if (host.previewSession) {
          host.previewSession(sessionId);
        }
      };

      const hasHostPreview = Boolean(initialCtx.previewSession ?? host.previewSession);
      const bubbleTransform = (raw: string): BubblePresentation =>
        host.transformBubble ? host.transformBubble(raw) : transformCaptainBubble(raw);

      const render = () => {
        if (disposed) return;
        root.render(
          <BubbleTransformer.Provider value={bubbleTransform}>
            <UserBubbleMarkdown.Provider value={currentCtx.composerEditor?.markdown ?? true}>
              <CaptainView
                composerEditor={currentCtx.composerEditor}
                client={currentCtx.client}
                sdkClient={sdkClient}
                locale={currentCtx.locale}
                theme={currentCtx.theme}
                sessions={currentState.sessions}
                runtimes={currentState.runtimes}
                principalRole={currentState.principalRole}
                onPreviewSession={hasHostPreview ? stablePreview : undefined}
                pushOverlayLayer={currentCtx.pushOverlayLayer}
                onEvent={currentCtx.onEvent ?? host.onEvent}
                onPluginEvent={currentCtx.onPluginEvent ?? host.onPluginEvent}
                onPendingCountChange={updateBadge}
              />
            </UserBubbleMarkdown.Provider>
          </BubbleTransformer.Provider>,
        );
      };

      const unsubHost = host.subscribe(() => {
        currentState = host.getState();
        render();
      });

      render();

      return {
        update(nextCtx: PierWorkspaceViewContext) {
          currentCtx = nextCtx;
          currentState = host.getState();
          render();
        },
        dispose() {
          disposed = true;
          activeViewCount = Math.max(0, activeViewCount - 1);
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
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    unsubEvents?.();
    unregisterBubbleTransformer();
    unregisterCommand();
    unregisterView();
  };
}

export default register;
