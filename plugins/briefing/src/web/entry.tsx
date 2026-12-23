import { createRoot } from 'react-dom/client';
import type {
  PierWebPluginHost,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import type { BriefingOnboardingHint, BriefingStatusSnapshot } from './types.ts';
import { BriefingView } from './BriefingView.tsx';
import { OnboardingHintBanner } from './OnboardingHintBanner.tsx';

export function register(host: PierWebPluginHost) {
  let actionableCount = 0;
  let onboardingHint: BriefingOnboardingHint | null = null;
  let lastCatalogRevision: number | undefined;
  const hintListeners = new Set<() => void>();

  const notifyHintListeners = () => {
    for (const fn of hintListeners) fn();
  };

  const updateBadge = (next: number) => {
    const safe = Number.isFinite(next) && next > 0 ? Math.trunc(next) : 0;
    if (safe !== actionableCount) {
      actionableCount = safe;
      host.invalidate();
    }
  };

  const pollStatus = () => {
    void host
      .request<BriefingStatusSnapshot>('/api/plugins/briefing/status')
      .then((snap) => {
        updateBadge(snap.counts.actionable);
        onboardingHint = snap.onboardingHint;
        notifyHintListeners();
      })
      .catch(() => undefined);
  };

  pollStatus();
  const unsubStatus = host.subscribe(() => {
    const rev = host.getState().catalogRevision;
    if (rev !== lastCatalogRevision) {
      lastCatalogRevision = rev;
      pollStatus();
    }
  });

  const unregisterHomeHint = host.registerSlot('home.attention', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier briefing home hint render failed'),
    });
    let currentCtx = initialCtx;
    let busy = false;

    const render = () => {
      root.render(
        <OnboardingHintBanner
          hint={onboardingHint}
          isEn={currentCtx.isEn}
          busy={busy}
          compact
          onEnableGlobalCoordinator={() => {
            if (busy) return;
            busy = true;
            render();
            void host
              .request('/api/plugins/briefing/coordinators', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  name: currentCtx.isEn ? 'Global Coordinator' : '全局总控',
                  scope: { kind: 'all' },
                  enabled: true,
                  setAsDefault: true,
                }),
              })
              .then(() => {
                onboardingHint = null;
                host.refreshCatalog();
                host.openWorkspaceView('briefing');
              })
              .finally(() => {
                busy = false;
                render();
              });
          }}
          onDismiss={() => {
            if (busy) return;
            busy = true;
            render();
            void host
              .request('/api/plugins/briefing/onboarding/dismiss', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({}),
              })
              .then(() => {
                onboardingHint = onboardingHint
                  ? { ...onboardingHint, shouldShow: false, dismissed: true }
                  : null;
              })
              .finally(() => {
                busy = false;
                render();
              });
          }}
        />,
      );
    };

    hintListeners.add(render);
    render();
    return {
      update(nextCtx) {
        currentCtx = nextCtx;
        render();
      },
      dispose() {
        hintListeners.delete(render);
        queueMicrotask(() => root.unmount());
      },
    };
  });

  const unregisterView = host.registerWorkspaceView({
    id: 'briefing',
    title: { zh: '待我处理', en: 'Briefing' },
    description: {
      zh: '待我处理与多实例总控',
      en: 'Needs-You queue & Briefing Coordinators',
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
    subtitle: 'Open Needs-You queue and Briefing Coordinators panel',
    group: 'Plugins',
    run: () => host.openWorkspaceView('briefing'),
  });

  return () => {
    unsubStatus();
    unregisterHomeHint();
    unregisterCommand();
    unregisterView();
  };
}
