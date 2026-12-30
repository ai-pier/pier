import { createRoot } from 'react-dom/client';
import type {
  PierWebPluginHost,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import type { BriefingOnboardingHint, BriefingStatusSnapshot } from './types.ts';
import { BriefingView } from './BriefingView.tsx';
import { OverviewSettingsPanel } from './OverviewSettingsPanel.tsx';

const CATALOG_POLL_DEBOUNCE_MS = 1_000;

export function register(host: PierWebPluginHost) {
  let actionableCount = 0;
  let overviewEnabled = false;
  let onboardingHint: BriefingOnboardingHint | null = null;
  let lastCatalogRevision: number | undefined;
  let statusSeq = 0;
  let activeViewCount = 0;
  let inFlightStatusPromise: Promise<void> | null = null;
  const stateListeners = new Set<() => void>();

  const notifyListeners = () => {
    for (const fn of stateListeners) fn();
  };

  const updateBadge = (next: number) => {
    const safe = Number.isFinite(next) && next > 0 ? Math.trunc(next) : 0;
    if (safe !== actionableCount) {
      actionableCount = safe;
      host.invalidate();
    }
  };

  const applyStatus = (snap: BriefingStatusSnapshot) => {
    let changed = false;
    const nextEnabled = Boolean(snap.overviewEnabled);
    if (nextEnabled !== overviewEnabled) {
      overviewEnabled = nextEnabled;
      changed = true;
    }
    const rawBadge =
      typeof snap.counts.actionNeeded === 'number'
        ? snap.counts.actionNeeded
        : snap.counts.actionable;
    const safeBadge = Number.isFinite(rawBadge) && rawBadge > 0 ? Math.trunc(rawBadge) : 0;
    if (safeBadge !== actionableCount) {
      actionableCount = safeBadge;
      changed = true;
    }
    onboardingHint = snap.onboardingHint;
    if (changed) host.invalidate();
    notifyListeners();
  };

  const pollStatus = (fresh = false) => {
    if (!fresh && inFlightStatusPromise) return;
    const seq = ++statusSeq;
    const url = fresh ? '/api/plugins/briefing/status?fresh=1' : '/api/plugins/briefing/status';
    const task = host
      .request<BriefingStatusSnapshot>(url)
      .then((snap) => {
        if (seq !== statusSeq) return;
        applyStatus(snap);
      })
      .catch((err) => {
        if (seq !== statusSeq) return;
        console.warn(
          '[pier.briefing] Background status poll failed:',
          err instanceof Error ? err.message : String(err),
        );
      })
      .finally(() => {
        if (inFlightStatusPromise === task) inFlightStatusPromise = null;
      });
    inFlightStatusPromise = task;
  };

  const activateOverview = async (openAfter = true) => {
    const seq = ++statusSeq;
    const snap = await host.request<BriefingStatusSnapshot>(
      '/api/plugins/briefing/onboarding/activate',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    if (seq === statusSeq) applyStatus(snap);
    if (openAfter) host.openWorkspaceView('briefing');
  };

  const setOverviewVisibility = async (enabled: boolean) => {
    const seq = ++statusSeq;
    const snap = await host.request<BriefingStatusSnapshot>(
      '/api/plugins/briefing/onboarding/visibility',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      },
    );
    if (seq === statusSeq) applyStatus(snap);
  };

  let pollDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let catalogDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingFreshPoll = false;
  const schedulePollStatus = (fresh = false) => {
    if (fresh) pendingFreshPoll = true;
    if (pollDebounceTimer !== undefined) clearTimeout(pollDebounceTimer);
    pollDebounceTimer = setTimeout(() => {
      pollDebounceTimer = undefined;
      const shouldFresh = pendingFreshPoll;
      pendingFreshPoll = false;
      pollStatus(shouldFresh);
    }, 120);
  };
  const scheduleCatalogPoll = () => {
    if (catalogDebounceTimer !== undefined) clearTimeout(catalogDebounceTimer);
    catalogDebounceTimer = setTimeout(() => {
      catalogDebounceTimer = undefined;
      if (activeViewCount > 0 || !overviewEnabled) return;
      pollStatus(false);
    }, CATALOG_POLL_DEBOUNCE_MS);
  };

  pollStatus();
  const unsubStatus = host.subscribe(() => {
    const rev = host.getState().catalogRevision;
    if (rev !== lastCatalogRevision) {
      lastCatalogRevision = rev;
      if (!overviewEnabled || activeViewCount > 0) return;
      scheduleCatalogPoll();
    }
  });
  const unsubEvents = host.onEvent?.((event) => {
    if (!overviewEnabled || activeViewCount > 0) return;
    if (event.type === 'session.read_cursors.updated') {
      schedulePollStatus(true);
    }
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
      activeViewCount += 1;
      if (catalogDebounceTimer !== undefined) {
        clearTimeout(catalogDebounceTimer);
        catalogDebounceTimer = undefined;
      }
      if (pollDebounceTimer !== undefined) {
        clearTimeout(pollDebounceTimer);
        pollDebounceTimer = undefined;
        pendingFreshPoll = false;
      }
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier overview view render failed'),
      });
      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let currentState: PierWebState = host.getState();
      let disposed = false;

      const stableOnSelectSession = (sessionId: string) => currentCtx.selectSession(sessionId);
      const stableOnOpenSidePaneTab = (tabId: string) => currentCtx.openSidePaneTab(tabId);
      const stableOnStatusChange = (snap: BriefingStatusSnapshot) => {
        statusSeq += 1;
        applyStatus(snap);
      };
      const stableOnAssist: PierWebPluginHost['configureWithCoordinator'] | undefined =
        host.configureWithCoordinator
          ? (request) => host.configureWithCoordinator!(request)
          : undefined;
      const stableOnOpenNewSession: PierWebPluginHost['openNewSession'] | undefined =
        host.openNewSession ? (opts) => host.openNewSession(opts) : undefined;
      const stableOnEvent: PierWebPluginHost['onEvent'] | undefined = host.onEvent
        ? (listener) => host.onEvent!(listener)
        : initialCtx.onEvent
          ? (listener) => (currentCtx.onEvent ?? initialCtx.onEvent)!(listener)
          : undefined;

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
            onSelectSession={stableOnSelectSession}
            onOpenSidePaneTab={stableOnOpenSidePaneTab}
            onBadgeCountChange={updateBadge}
            onStatusChange={stableOnStatusChange}
            onAssist={stableOnAssist}
            onOpenNewSession={stableOnOpenNewSession}
            onEvent={stableOnEvent}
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
          activeViewCount = Math.max(0, activeViewCount - 1);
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
    if (pollDebounceTimer !== undefined) clearTimeout(pollDebounceTimer);
    if (catalogDebounceTimer !== undefined) clearTimeout(catalogDebounceTimer);
    unsubEvents?.();
    unsubStatus();
    unregisterSettings();
    unregisterCommand();
    unregisterView();
  };
}
