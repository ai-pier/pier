import { createRoot } from 'react-dom/client';
import type {
  PierWebPluginHost,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import type { BriefingOnboardingHint, BriefingStatusSnapshot } from './types.ts';
import { BriefingView } from './BriefingView.tsx';
import { OnboardingHintBanner } from './OnboardingHintBanner.tsx';
import { OverviewSettingsPanel } from './OverviewSettingsPanel.tsx';

const BACKLOG_POLL_INTERVAL_MS = 60_000;

export function register(host: PierWebPluginHost) {
  let actionableCount = 0;
  let overviewEnabled = false;
  let onboardingHint: BriefingOnboardingHint | null = null;
  let lastCatalogRevision: number | undefined;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const stateListeners = new Set<() => void>();

  const notifyListeners = () => {
    for (const fn of stateListeners) fn();
  };

  const stopPollTimer = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const updateBadge = (next: number) => {
    const safe = Number.isFinite(next) && next > 0 ? Math.trunc(next) : 0;
    if (safe !== actionableCount) {
      actionableCount = safe;
      host.invalidate();
    }
  };

  const syncPollTimer = () => {
    const shouldPoll = !overviewEnabled && !onboardingHint?.dismissed;
    if (!shouldPoll) {
      stopPollTimer();
      return;
    }
    if (pollTimer === null) {
      pollTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        pollStatus();
      }, BACKLOG_POLL_INTERVAL_MS);
    }
  };

  const applyStatus = (snap: BriefingStatusSnapshot) => {
    let changed = false;
    const nextEnabled = Boolean(snap.overviewEnabled);
    if (nextEnabled !== overviewEnabled) {
      overviewEnabled = nextEnabled;
      changed = true;
    }
    const safeBadge =
      Number.isFinite(snap.counts.actionable) && snap.counts.actionable > 0
        ? Math.trunc(snap.counts.actionable)
        : 0;
    if (safeBadge !== actionableCount) {
      actionableCount = safeBadge;
      changed = true;
    }
    onboardingHint = snap.onboardingHint;
    syncPollTimer();
    if (changed) host.invalidate();
    notifyListeners();
  };

  const pollStatus = () => {
    void host
      .request<BriefingStatusSnapshot>('/api/plugins/briefing/status')
      .then(applyStatus)
      .catch(() => undefined);
  };

  const activateOverview = async (openAfter = true) => {
    const snap = await host.request<BriefingStatusSnapshot>(
      '/api/plugins/briefing/onboarding/activate',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    applyStatus(snap);
    if (openAfter) host.openWorkspaceView('briefing');
  };

  const setOverviewVisibility = async (enabled: boolean) => {
    const snap = await host.request<BriefingStatusSnapshot>(
      '/api/plugins/briefing/onboarding/visibility',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      },
    );
    applyStatus(snap);
  };

  const dismissHint = async () => {
    const res = await host.request<{ onboardingHint: BriefingOnboardingHint }>(
      '/api/plugins/briefing/onboarding/dismiss',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    onboardingHint = res.onboardingHint;
    syncPollTimer();
    notifyListeners();
  };

  const resetHint = async () => {
    const res = await host.request<{ onboardingHint: BriefingOnboardingHint }>(
      '/api/plugins/briefing/onboarding/reset-hint',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    onboardingHint = res.onboardingHint;
    syncPollTimer();
    notifyListeners();
  };

  pollStatus();
  syncPollTimer();
  const unsubStatus = host.subscribe(() => {
    const rev = host.getState().catalogRevision;
    if (rev !== lastCatalogRevision) {
      lastCatalogRevision = rev;
      pollStatus();
    }
  });

  const unregisterSidebarBanner = host.registerSlot('sidebar.banner', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier overview sidebar hint render failed'),
    });
    let currentCtx = initialCtx;
    let busy = false;
    let disposed = false;

    const render = () => {
      if (disposed) return;
      root.render(
        <OnboardingHintBanner
          hint={onboardingHint}
          hidden={overviewEnabled || currentCtx.hasActiveFilter}
          isEn={currentCtx.isEn}
          busy={busy}
          onActivateOverview={() => {
            if (busy) return;
            busy = true;
            render();
            void activateOverview(true).finally(() => {
              busy = false;
              render();
            });
          }}
          onDismiss={() => {
            if (busy) return;
            busy = true;
            render();
            void dismissHint().finally(() => {
              busy = false;
              render();
            });
          }}
        />,
      );
    };

    stateListeners.add(render);
    render();
    return {
      update(nextCtx) {
        currentCtx = nextCtx;
        render();
      },
      dispose() {
        disposed = true;
        stateListeners.delete(render);
        queueMicrotask(() => root.unmount());
      },
    };
  });

  const unregisterSettings = host.registerSlot('settings.plugin', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier overview settings panel render failed'),
    });
    let currentCtx = initialCtx;
    let busy = false;
    let error: string | null = null;
    let disposed = false;

    const runAction = (fn: () => Promise<void>) => {
      if (busy || disposed) return;
      busy = true;
      error = null;
      render();
      void fn()
        .catch((err) => {
          error = err instanceof Error ? err.message : String(err);
        })
        .finally(() => {
          busy = false;
          render();
        });
    };

    const render = () => {
      if (disposed) return;
      root.render(
        <OverviewSettingsPanel
          isEn={currentCtx.isEn}
          overviewEnabled={overviewEnabled}
          onboardingHint={onboardingHint}
          busy={busy}
          error={error}
          onActivate={() => runAction(() => activateOverview(true))}
          onHide={() => runAction(() => setOverviewVisibility(false))}
          onOpenOverview={() => host.openWorkspaceView('briefing')}
          onResetHint={() => runAction(() => resetHint())}
        />,
      );
    };

    stateListeners.add(render);
    pollStatus();
    render();
    return {
      update(nextCtx) {
        currentCtx = nextCtx;
        render();
      },
      dispose() {
        disposed = true;
        stateListeners.delete(render);
        queueMicrotask(() => root.unmount());
      },
    };
  });

  const unregisterView = host.registerWorkspaceView({
    id: 'briefing',
    title: { zh: '总览', en: 'Overview' },
    description: {
      zh: '总览 · 统一收拢待拍板与多事项统筹',
      en: 'Overview · Unify pending decisions & multi-matter coordination',
    },
    icon: 'bell',
    order: 10,
    placement: 'primary',
    isVisible: () => overviewEnabled,
    getBadgeCount: () => actionableCount,
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier overview view render failed'),
      });
      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let currentState: PierWebState = host.getState();
      let disposed = false;

      const render = () => {
        if (disposed) return;
        root.render(
          <BriefingView
            client={currentCtx.client}
            locale={currentCtx.locale}
            theme={currentCtx.theme}
            sessions={currentState.sessions}
            runtimes={currentState.runtimes}
            devices={currentState.devices}
            principalRole={currentState.principalRole}
            catalogRevision={currentState.catalogRevision}
            onSelectSession={(sessionId) => currentCtx.selectSession(sessionId)}
            onOpenSidePaneTab={(tabId) => currentCtx.openSidePaneTab(tabId)}
            onBadgeCountChange={updateBadge}
            onStatusChange={applyStatus}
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
          disposed = true;
          unsubscribe();
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  const unregisterCommand = host.registerCommand({
    id: 'open-briefing',
    title: 'Overview / 总览',
    subtitle: 'Open Overview & multi-matter coordination panel',
    group: 'Plugins',
    when: () => overviewEnabled,
    run: () => host.openWorkspaceView('briefing'),
  });

  return () => {
    stopPollTimer();
    unsubStatus();
    unregisterSidebarBanner();
    unregisterSettings();
    unregisterCommand();
    unregisterView();
  };
}
