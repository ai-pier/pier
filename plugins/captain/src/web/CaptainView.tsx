import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PierEvent, RuntimeSource } from '@ai-pier/core';
import type {
  HostSessionBeforeSendPayload,
  HostSessionMountHandle,
  HostSessionMountOptions,
  PierSidePaneClient,
} from '@ai-pier/core/plugin';
import type { CaptainDecisionCard, CaptainDecisionOption } from '../model.ts';
import type { HandoverCaptainRequest, StartCaptainRequest } from './api.ts';
import { CaptainComposerDock } from './CaptainComposerDock.tsx';
import { CaptainOnboarding } from './CaptainOnboarding.tsx';
import {
  applyTranscriptScrollMetrics,
  closeDockPanels,
  createInitialDockState,
  getDecisionSourceLabel,
  PROGRAMMATIC_SCROLL_SUPPRESS_MS,
  reconcileDockDecisions,
  toggleDockPanel,
  type CaptainDockPanel,
  type CaptainDockState,
} from './dock-state.ts';
import { getCaptainCopy, type CaptainLocale } from './i18n.ts';
import { MattersDegradedBanner } from './MattersDegradedBanner.tsx';
import { PierSelect } from './pier-react.ts';
import { PolicyDrawer } from './PolicyDrawer.tsx';
import { useCaptainState } from './useCaptainState.ts';

export interface CaptainViewProps {
  client: PierSidePaneClient;
  locale: CaptainLocale;
  theme: 'light' | 'dark';
  visible: boolean;
  runtimes: readonly RuntimeSource[];
  principalRole?: 'admin' | 'user';
  mountHostSession?: (options: HostSessionMountOptions) => HostSessionMountHandle;
  onPreviewSession?: (sessionId: string) => void;
  onRefreshCatalog?: () => void;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  onEvent?: (listener: (event: PierEvent) => void) => () => void;
  onPluginEvent?: (pluginIdOrType: string, listener: (event: PierEvent) => void) => () => void;
  onPendingCountChange?: (count: number) => void;
}

export function CaptainView({
  client,
  locale,
  theme,
  visible,
  runtimes,
  principalRole,
  mountHostSession,
  onPreviewSession,
  onRefreshCatalog,
  pushOverlayLayer,
  onEvent,
  onPluginEvent,
  onPendingCountChange,
}: CaptainViewProps) {
  const copy = useMemo(() => getCaptainCopy(locale), [locale]);
  const state = useCaptainState({
    client,
    visible,
    onEvent,
    onPluginEvent,
    onPendingCountChange,
  });

  const [dockState, setDockState] = useState<CaptainDockState>(createInitialDockState);
  const [routeTarget, setRouteTarget] = useState<CaptainDecisionCard | null>(null);
  const [digestVisited, setDigestVisited] = useState(false);
  const [policyDrawerOpen, setPolicyDrawerOpen] = useState(false);

  const sessionContainerRef = useRef<HTMLDivElement | null>(null);
  const hostHandleRef = useRef<HostSessionMountHandle | null>(null);
  const suppressScrollFoldUntilRef = useRef(0);
  const lastScrollTopRef = useRef<number | null>(null);
  const prevVisibleRef = useRef(visible);
  const visibleRef = useRef(visible);
  if (visible && !prevVisibleRef.current) {
    // Synchronously guard before layout/scroll restoration fires on <Activity mode="visible">.
    suppressScrollFoldUntilRef.current = performance.now() + 500;
  }
  prevVisibleRef.current = visible;
  visibleRef.current = visible;
  const routeTargetRef = useRef<CaptainDecisionCard | null>(routeTarget);
  routeTargetRef.current = routeTarget;
  const decisionsRef = useRef(state.decisions);
  decisionsRef.current = state.decisions;
  const decideFnRef = useRef(state.decideDecision);
  decideFnRef.current = state.decideDecision;
  const pushNoteRef = useRef(state.pushReceiptNote);
  pushNoteRef.current = state.pushReceiptNote;
  const showToastRef = useRef(state.showToast);
  showToastRef.current = state.showToast;
  const copyRef = useRef(copy);
  copyRef.current = copy;

  // Detached portal containers handed to host.mountHostSession; preserved across updates.
  const aboveComposerEl = useMemo(() => {
    const el = document.createElement('div');
    el.className = 'pier-cap-above-composer-portal';
    return el;
  }, []);

  const headerExtraEl = useMemo(() => {
    const el = document.createElement('div');
    el.className = 'pier-cap-header-extra-portal';
    return el;
  }, []);

  // Reconcile dock pagination, default expansion, and +N newly arrived count on server updates.
  useEffect(() => {
    setDockState((prev) =>
      reconcileDockDecisions(prev, state.decisions, routeTargetRef.current !== null),
    );
  }, [state.decisions]);

  // Clear RouteChip automatically if the targeted decision was resolved elsewhere.
  useEffect(() => {
    if (!routeTarget) return;
    if (!state.decisions.some((d) => d.id === routeTarget.id)) {
      setRouteTarget(null);
    }
  }, [routeTarget, state.decisions]);

  // Reset digestVisited when new unseen high-signal digest items arrive.
  const latestDigestId = state.digest.entries[0]?.id ?? '';
  useEffect(() => {
    if (state.digest.needsLook) {
      setDigestVisited(false);
    }
  }, [latestDigestId, state.digest.needsLook]);

  // Suppress scroll-fold across layout restoration when returning from <Activity mode="hidden">.
  useLayoutEffect(() => {
    if (visible) {
      suppressScrollFoldUntilRef.current = performance.now() + 500;
    }
  }, [visible]);

  // Close transient PolicyDrawer whenever Captain enters <Activity mode="hidden">.
  useEffect(() => {
    if (!visible) {
      setPolicyDrawerOpen(false);
    }
  }, [visible]);

  const handleClosePolicyDrawer = useCallback(() => {
    setPolicyDrawerOpen(false);
  }, []);

  const handleRouteBeforeSend = useCallback(
    async (payload: HostSessionBeforeSendPayload): Promise<{ handled: boolean }> => {
      const target = routeTargetRef.current;
      if (!target) return { handled: false };
      const trimmed = payload.text.trim();
      const imageCount = payload.images?.length ?? 0;
      if (!trimmed && imageCount === 0) return { handled: false };

      const replyText =
        trimmed && imageCount > 0
          ? `${trimmed}\n\n[${imageCount} attached image(s)]`
          : trimmed || `[${imageCount} attached image(s)]`;
      const receiptNote = await decideFnRef.current(target, { replyText });
      setRouteTarget(null);
      pushNoteRef.current('✓', receiptNote);
      showToastRef.current(
        target.sourceKind === 'captain'
          ? copyRef.current.toastCaptainReplied
          : copyRef.current.toastRouteSent,
      );
      return { handled: true };
    },
    [],
  );

  const captainSessionId = state.captain?.sessionId;
  const captainHeaderTitle = state.captain?.name?.trim() || copy.title;
  const captainHeaderTitleRef = useRef(captainHeaderTitle);
  captainHeaderTitleRef.current = captainHeaderTitle;
  const hasMountHostSession = typeof mountHostSession === 'function';
  const mountHostSessionRef = useRef(mountHostSession);
  mountHostSessionRef.current = mountHostSession;

  // Mount the REAL AI Pier <SessionThreadPane /> + <Composer /> into full-width stage.
  useLayoutEffect(() => {
    const container = sessionContainerRef.current;
    const mountFn = mountHostSessionRef.current;
    if (!hasMountHostSession || !mountFn || !captainSessionId || !container) return;

    suppressScrollFoldUntilRef.current = performance.now() + PROGRAMMATIC_SCROLL_SUPPRESS_MS;
    const activeTarget = routeTargetRef.current;
    const handle = mountFn({
      sessionId: captainSessionId,
      container,
      aboveComposerContainer: aboveComposerEl,
      headerExtraContainer: headerExtraEl,
      composerPlaceholder: activeTarget
        ? copyRef.current.routeComposerPlaceholder(getDecisionSourceLabel(activeTarget))
        : copyRef.current.composerPlaceholder,
      titleOverride: captainHeaderTitleRef.current,
      hideComposerCwd: true,
      onBeforeSend: activeTarget ? handleRouteBeforeSend : undefined,
    });
    hostHandleRef.current = handle;

    const offScroll = handle.onTranscriptScroll((metrics) => {
      if (!visibleRef.current) return;
      const prevScrollTop = lastScrollTopRef.current;
      lastScrollTopRef.current = metrics.scrollTop;
      setDockState((prev) => {
        const next = applyTranscriptScrollMetrics(
          prev,
          metrics,
          decisionsRef.current,
          routeTargetRef.current !== null,
          performance.now(),
          suppressScrollFoldUntilRef.current,
          prevScrollTop,
        );
        if (prev.scrollFolded && !next.scrollFolded && next.activePanel === 'decision') {
          suppressScrollFoldUntilRef.current = performance.now() + 500;
          requestAnimationFrame(() => {
            suppressScrollFoldUntilRef.current = performance.now() + 500;
            hostHandleRef.current?.scrollToBottom('auto');
          });
        }
        return next;
      });
    });

    return () => {
      offScroll();
      lastScrollTopRef.current = null;
      handle.dispose();
      if (hostHandleRef.current === handle) {
        hostHandleRef.current = null;
      }
    };
  }, [
    hasMountHostSession,
    captainSessionId,
    aboveComposerEl,
    headerExtraEl,
    handleRouteBeforeSend,
  ]);

  // Synchronize RouteChip placeholder, header title & onBeforeSend intercept without remounting the session portal.
  useEffect(() => {
    const handle = hostHandleRef.current;
    if (!handle) return;
    handle.update({
      composerPlaceholder: routeTarget
        ? copy.routeComposerPlaceholder(getDecisionSourceLabel(routeTarget))
        : copy.composerPlaceholder,
      titleOverride: captainHeaderTitle,
      hideComposerCwd: true,
      onBeforeSend: routeTarget ? handleRouteBeforeSend : undefined,
    });
  }, [captainHeaderTitle, copy, handleRouteBeforeSend, routeTarget]);

  const handlePreviewSession = useCallback(
    (sessionId: string) => {
      if (onPreviewSession) {
        onPreviewSession(sessionId);
        return;
      }
      state.showToast(copy.previewUnavailable);
    },
    [copy.previewUnavailable, onPreviewSession, state],
  );

  const handleTogglePanel = useCallback(
    (panel: Exclude<CaptainDockPanel, null>) => {
      if (panel === 'decision' && state.decisions.length === 0) {
        state.showToast(copy.capsuleNoDecisionsToast);
        return;
      }
      if (panel === 'digest') {
        setDigestVisited(true);
      }
      suppressScrollFoldUntilRef.current = performance.now() + 500;
      setDockState((prev) => toggleDockPanel(prev, panel, state.decisions));
    },
    [copy.capsuleNoDecisionsToast, state],
  );

  const handleClosePanels = useCallback(() => {
    setDockState((prev) => closeDockPanels(prev));
  }, []);

  const handleSelectDecisionId = useCallback((id: string) => {
    setDockState((prev) => ({ ...prev, selectedDecisionId: id }));
  }, []);

  const handleLocateMessage = useCallback(
    (card: CaptainDecisionCard) => {
      suppressScrollFoldUntilRef.current = performance.now() + 800;
      setDockState((prev) => closeDockPanels(prev));
      const handle = hostHandleRef.current;
      if (!handle?.scrollToMessage) {
        state.showToast(copy.locateUnavailable);
        return;
      }
      void Promise.resolve(
        handle.scrollToMessage(card.sourceMessageId ?? '', {
          ...(card.sourceTurnId && { turnId: card.sourceTurnId }),
          highlight: true,
          align: 'center',
        }),
      ).then((located) => {
        if (!located) state.showToast(copy.locateUnavailable);
      });
    },
    [copy.locateUnavailable, state],
  );

  const handleChooseOption = useCallback(
    async (card: CaptainDecisionCard, option: CaptainDecisionOption) => {
      const receiptNote = await state.decideDecision(card, { optionId: option.id });
      state.pushReceiptNote('✓', receiptNote);
      state.showToast(
        option.action === 'dismiss'
          ? copy.toastDismissed
          : card.sourceKind === 'captain'
            ? copy.toastCaptainReplied
            : copy.toastDecisionSent,
      );
    },
    [copy.toastCaptainReplied, copy.toastDecisionSent, copy.toastDismissed, state],
  );

  const handleDismissDecision = useCallback(
    async (card: CaptainDecisionCard) => {
      await state.dismissDecision(card);
      const label = getDecisionSourceLabel(card);
      state.pushReceiptNote('✓', copy.receiptDismissed(label));
      state.showToast(copy.toastDismissed);
    },
    [copy, state],
  );

  const handleDelegate = useCallback(
    async (card: CaptainDecisionCard) => {
      const receiptNote = await state.decideDecision(card, { delegateToCaptain: true });
      state.pushReceiptNote('↻', receiptNote);
      state.showToast(copy.toastDelegated);
    },
    [copy.toastDelegated, state],
  );

  const handleLearnProgress = useCallback(
    async (card: CaptainDecisionCard) => {
      await state.learnProgress(card, 'matter');
      const label = getDecisionSourceLabel(card);
      state.pushReceiptNote('✦', copy.receiptLearnProgress(label));
      state.showToast(copy.toastLearnProgress);
    },
    [copy, state],
  );

  const handleReplyInComposer = useCallback((card: CaptainDecisionCard) => {
    setRouteTarget(card);
    setDockState((prev) => ({ ...prev, activePanel: null, scrollFolded: false }));
    queueMicrotask(() => {
      suppressScrollFoldUntilRef.current = performance.now() + PROGRAMMATIC_SCROLL_SUPPRESS_MS;
      hostHandleRef.current?.focusComposer();
    });
  }, []);

  const handleClearRouteTarget = useCallback(() => {
    setRouteTarget(null);
  }, []);

  const handleStartCaptain = useCallback(
    async (input: StartCaptainRequest) => {
      await state.startCaptain(input);
      onRefreshCatalog?.();
      state.showToast(copy.toastCaptainStarted);
    },
    [copy.toastCaptainStarted, onRefreshCatalog, state],
  );

  const handleHandoverCaptain = useCallback(
    async (input: HandoverCaptainRequest) => {
      const result = await state.handoverCaptain(input);
      onRefreshCatalog?.();
      state.showToast(copy.toastCaptainHandedOver(result.toGeneration));
      return result;
    },
    [copy, onRefreshCatalog, state],
  );

  const handleResolveChoice = useCallback(
    async (choice: Parameters<typeof state.resolveChoice>[0], optionId: string) => {
      await state.resolveChoice(choice, optionId);
      state.showToast(copy.toastChoiceResolved);
    },
    [copy.toastChoiceResolved, state],
  );

  const handleDeletePolicy = useCallback(
    async (policyId: string) => {
      await state.deleteTriagePolicy(policyId);
      state.showToast(copy.toastPolicyDeleted);
    },
    [copy.toastPolicyDeleted, state],
  );

  const handleUpdateExclusion = useCallback(
    async (matterId: string, mode: 'mute' | 'unmute' | 'isolate' | 'unisolate') => {
      await state.updateExclusion(matterId, mode);
      state.showToast(
        mode === 'mute'
          ? copy.toastMuted
          : mode === 'isolate'
            ? copy.toastIsolated
            : copy.toastRestored,
      );
    },
    [copy.toastIsolated, copy.toastMuted, copy.toastRestored, state],
  );

  const headerExtraContent = state.captain ? (
    <div className="pier-cap-header-extra" data-testid="captain-header-extra">
      <span className="pier-cap-header-meta" data-testid="captain-header-meta">
        {copy.managedMattersLabel(state.managedMatterCount)}
      </span>

      {state.captains.length > 1 ? (
        <PierSelect
          className="pier-cap-switcher"
          variant="compact"
          locale={locale}
          theme={theme}
          testId="captain-switcher"
          ariaLabel={copy.switchCaptainLabel}
          value={state.captain.id}
          onChange={state.setActiveCaptainId}
          options={state.captains.map((cap) => ({
            value: cap.id,
            label: cap.name,
          }))}
        />
      ) : null}

      <button
        type="button"
        className="pier-cap-policy-btn"
        data-testid="captain-policy-btn"
        onClick={() => setPolicyDrawerOpen(true)}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
        <span>{copy.policyBtn}</span>
        {state.policies.length > 0 ? (
          <span className="pier-cap-policy-count" data-testid="captain-policy-count">
            {state.policies.length}
          </span>
        ) : null}
      </button>
    </div>
  ) : null;

  return (
    <div className="pier-cap-root" data-theme={theme} data-testid="captain-view-root">
      {state.mattersStatus && state.mattersStatus.dependency !== 'ready' ? (
        <MattersDegradedBanner
          copy={copy}
          dependency={state.mattersStatus.dependency}
          message={state.mattersStatus.message}
          isAdmin={principalRole !== 'user'}
          onManageMatters={state.manageMatters}
        />
      ) : null}

      {state.error ? (
        <div className="pier-cap-error-banner" role="alert" data-testid="captain-global-error">
          {state.error}
        </div>
      ) : null}

      {!state.loading && !state.captain ? (
        <CaptainOnboarding copy={copy} runtimes={runtimes} onStart={handleStartCaptain} />
      ) : state.captain?.sessionId ? (
        mountHostSession ? (
          <div
            ref={sessionContainerRef}
            className="pier-cap-session-stage"
            data-testid="captain-session-stage"
            data-captain-id={state.captain.id}
            data-captain-session-id={state.captain.sessionId}
          />
        ) : (
          <div className="pier-cap-error-banner" role="alert">
            {copy.hostSessionUnsupported}
          </div>
        )
      ) : (
        <div className="pier-cap-loading-stage" data-testid="captain-loading" />
      )}

      {state.captain?.sessionId && mountHostSession
        ? createPortal(headerExtraContent, headerExtraEl)
        : null}

      {state.captain?.sessionId && mountHostSession
        ? createPortal(
            <CaptainComposerDock
              copy={copy}
              captainSessionId={state.captain.sessionId}
              activePanel={dockState.activePanel}
              selectedDecisionId={dockState.selectedDecisionId}
              newArrivedCount={dockState.newArrivedCount}
              digestVisited={digestVisited}
              decisions={state.decisions}
              digest={state.digest}
              choices={state.choices}
              routeTarget={routeTarget}
              receiptNotes={state.receiptNotes}
              onTogglePanel={handleTogglePanel}
              onClosePanels={handleClosePanels}
              onSelectDecisionId={handleSelectDecisionId}
              onPreviewSession={handlePreviewSession}
              onLocateMessage={handleLocateMessage}
              onChooseOption={handleChooseOption}
              onDelegate={handleDelegate}
              onLearnProgress={handleLearnProgress}
              onDismiss={handleDismissDecision}
              onReplyInComposer={handleReplyInComposer}
              onClearRouteTarget={handleClearRouteTarget}
              onResolveChoice={handleResolveChoice}
              onDismissReceiptNote={state.dismissReceiptNote}
              onLoadMoreDigest={state.loadMoreDigest}
            />,
            aboveComposerEl,
          )
        : null}

      <PolicyDrawer
        open={visible && policyDrawerOpen}
        visible={visible}
        onClose={handleClosePolicyDrawer}
        pushOverlayLayer={pushOverlayLayer}
        copy={copy}
        locale={locale}
        theme={theme}
        captain={state.captain}
        captains={state.captains}
        decisions={state.decisions}
        runningMatters={state.runningMatters}
        digestEntries={state.digest.entries}
        policies={state.policies}
        runtimes={runtimes}
        onDeletePolicy={handleDeletePolicy}
        onUpdateExclusion={handleUpdateExclusion}
        onSetStandaloneWatch={state.setStandaloneWatch}
        onUpdateSessionMute={state.updateSessionMute}
        onCreateCaptain={handleStartCaptain}
        onHandoverCaptain={handleHandoverCaptain}
        onDeleteCaptain={async (id) => {
          await state.deleteCaptain(id);
          state.showToast(copy.toastCaptainDeleted);
        }}
      />

      {state.toast ? (
        <div className="pier-cap-toast-host" role="status" aria-live="polite">
          <div className="pier-cap-toast" data-testid="captain-toast">
            {state.toast}
          </div>
        </div>
      ) : null}
    </div>
  );
}
