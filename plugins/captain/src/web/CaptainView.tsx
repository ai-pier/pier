import { useCallback, useMemo, useState } from 'react';
import type { PierEvent, RuntimeSource, Session } from '@ai-pier/core';
import type { PierComposerEditor, PierSidePaneClient } from '@ai-pier/core/plugin';
import { CaptainConversation } from './CaptainConversation.tsx';
import { CaptainHeader } from './CaptainHeader.tsx';
import { CaptainOnboarding } from './CaptainOnboarding.tsx';
import { getCaptainCopy, type CaptainLocale } from './i18n.ts';
import { MattersDegradedBanner } from './MattersDegradedBanner.tsx';
import { MobileSheet } from './MobileSheet.tsx';
import { PierSessionOverlay, type PierSessionEmbedClient } from './pier-react.ts';
import { SettingsDrawer } from './SettingsDrawer.tsx';
import { SituationPane, type SituationTab } from './SituationPane.tsx';
import { useCaptainState } from './useCaptainState.ts';

export interface CaptainViewProps {
  client: PierSidePaneClient;
  sdkClient?: PierSessionEmbedClient;
  composerEditor?: PierComposerEditor;
  locale: CaptainLocale;
  theme: 'light' | 'dark';
  sessions: readonly Session[];
  runtimes: readonly RuntimeSource[];
  principalRole?: 'admin' | 'user';
  onPreviewSession?: (sessionId: string) => void;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  onEvent?: (listener: (event: PierEvent) => void) => () => void;
  onPluginEvent?: (pluginIdOrType: string, listener: (event: PierEvent) => void) => () => void;
  onPendingCountChange?: (count: number) => void;
}

export function CaptainView({
  client,
  sdkClient,
  composerEditor,
  locale,
  theme,
  sessions,
  runtimes,
  principalRole,
  onPreviewSession,
  pushOverlayLayer,
  onEvent,
  onPluginEvent,
  onPendingCountChange,
}: CaptainViewProps) {
  const copy = useMemo(() => getCaptainCopy(locale), [locale]);
  const state = useCaptainState({
    client,
    onEvent,
    onPluginEvent,
    onPendingCountChange,
  });

  const [activeTab, setActiveTab] = useState<SituationTab>('pending');
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [fallbackPreviewSessionId, setFallbackPreviewSessionId] = useState<string | null>(null);

  const captainSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const c of state.captains) {
      if (c.sessionId) ids.add(c.sessionId);
    }
    return ids;
  }, [state.captains]);

  const runningCount = useMemo(() => {
    const activeSessions = sessions.filter(
      (s) =>
        !captainSessionIds.has(s.id) &&
        (s.activity.state === 'running' ||
          s.activity.state === 'waiting-approval' ||
          s.activity.state === 'waiting-input'),
    ).length;
    const activeRoutes = state.routes.filter(
      (r) => r.state === 'delivered' || r.state === 'dispatching',
    ).length;
    return activeSessions + activeRoutes;
  }, [captainSessionIds, sessions, state.routes]);

  const handlePreviewSession = useCallback(
    (sessionId: string) => {
      if (onPreviewSession) {
        onPreviewSession(sessionId);
        return;
      }
      if (sdkClient) {
        setFallbackPreviewSessionId(sessionId);
        return;
      }
      state.showToast(copy.previewUnavailable);
    },
    [copy.previewUnavailable, onPreviewSession, sdkClient, state],
  );

  const handleStartCaptain = useCallback(
    async (input: Parameters<typeof state.startCaptain>[0]) => {
      await state.startCaptain(input);
      state.showToast(copy.toastCaptainStarted);
    },
    [copy.toastCaptainStarted, state],
  );

  const handleResolveChoice = useCallback(
    async (choice: Parameters<typeof state.resolveChoice>[0], optionId: string) => {
      await state.resolveChoice(choice, optionId);
      state.showToast(copy.toastChoiceResolved);
    },
    [copy.toastChoiceResolved, state],
  );

  const handleReplyInbox = useCallback(
    async (item: Parameters<typeof state.replyInbox>[0], text: string) => {
      await state.replyInbox(item, text);
      state.showToast(copy.toastReplySent);
    },
    [copy.toastReplySent, state],
  );

  const handleSnoozeInbox = useCallback(
    async (item: Parameters<typeof state.snoozeInbox>[0]) => {
      await state.snoozeInbox(item);
      state.showToast(copy.toastSnoozed);
    },
    [copy.toastSnoozed, state],
  );

  const handleDismissInbox = useCallback(
    async (item: Parameters<typeof state.dismissInbox>[0]) => {
      await state.dismissInbox(item);
      state.showToast(copy.toastDismissed);
    },
    [copy.toastDismissed, state],
  );

  const handleMuteMatter = useCallback(
    async (matterId: string) => {
      await state.updateExclusion(matterId, 'mute');
      state.showToast(copy.toastMuted);
    },
    [copy.toastMuted, state],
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

  const handleRefreshDigest = useCallback(async () => {
    await state.refreshAll();
    state.showToast(copy.toastDigestRefreshed);
  }, [copy.toastDigestRefreshed, state]);

  const situationNode = (headerExtra?: React.ReactNode) => (
    <SituationPane
      activeTab={activeTab}
      onTabChange={setActiveTab}
      locale={locale}
      copy={copy}
      pendingItems={state.pendingItems}
      historyItems={state.historyItems}
      routes={state.routes}
      sessions={sessions}
      captainSessionIds={captainSessionIds}
      projection={state.projection}
      onReplyInbox={handleReplyInbox}
      onSnoozeInbox={handleSnoozeInbox}
      onDismissInbox={handleDismissInbox}
      onMuteMatter={handleMuteMatter}
      onPreviewSession={handlePreviewSession}
      onRefreshDigest={handleRefreshDigest}
      headerExtra={headerExtra}
    />
  );

  const visiblePolicyCount = state.policies.filter(
    (p) => p.key !== 'digest.morning.enabled' && p.key !== 'digest.evening.enabled',
  ).length;

  return (
    <div className="pier-cap-root" data-theme={theme} data-testid="captain-view-root">
      <div
        className={`pier-cap-grid ${rightCollapsed ? 'is-right-collapsed' : ''}`}
        data-testid="captain-workspace-grid"
      >
        <main className="pier-cap-main">
          <CaptainHeader
            copy={copy}
            locale={locale}
            theme={theme}
            status={state.status}
            captains={state.captains}
            activeCaptain={state.activeCaptain}
            pendingCount={state.pendingItems.length}
            policyCount={visiblePolicyCount}
            rightCollapsed={rightCollapsed}
            onSelectCaptain={state.setActiveCaptainId}
            onOpenSettings={() => setSettingsOpen(true)}
            onToggleRightPane={() => setRightCollapsed((prev) => !prev)}
            onExpandPending={() => {
              setRightCollapsed(false);
              setActiveTab('pending');
            }}
          />

          <button
            type="button"
            className="pier-cap-mobile-strip"
            data-testid="captain-mobile-strip"
            onClick={() => setMobileSheetOpen(true)}
          >
            <span className="pier-cap-mobile-strip-left">
              <span
                className={`pier-cap-dot ${state.pendingItems.length > 0 ? 'is-red' : 'is-green'}`}
              />
              <span>{copy.mobileStripSummary(state.pendingItems.length, runningCount)}</span>
            </span>
            <span className="pier-cap-mobile-strip-action">{copy.mobileStripExpand}</span>
          </button>

          {state.status && state.status.mattersDependency !== 'ready' ? (
            <MattersDegradedBanner
              copy={copy}
              dependency={state.status.mattersDependency}
              message={state.status.mattersMessage}
              isAdmin={principalRole !== 'user'}
              onManageMatters={state.manageMatters}
            />
          ) : null}

          {state.error ? (
            <div className="pier-cap-error-banner" role="alert" data-testid="captain-global-error">
              {state.error}
            </div>
          ) : null}

          {!state.loading && !state.activeCaptain ? (
            <CaptainOnboarding copy={copy} runtimes={runtimes} onStart={handleStartCaptain} />
          ) : state.activeCaptain ? (
            <CaptainConversation
              captain={state.activeCaptain}
              sdkClient={sdkClient}
              composerEditor={composerEditor}
              locale={locale}
              copy={copy}
              routes={state.routes}
              choices={state.choices}
              onResolveChoice={handleResolveChoice}
              onPreviewSession={handlePreviewSession}
              onMessageSent={() => void state.refreshAll()}
            />
          ) : (
            <div className="pier-cap-loading-stage" data-testid="captain-loading" />
          )}
        </main>

        <aside
          className="pier-cap-status-pane"
          aria-hidden={rightCollapsed}
          data-testid="captain-desktop-situation"
        >
          {situationNode()}
        </aside>
      </div>

      <MobileSheet
        open={mobileSheetOpen}
        onClose={() => setMobileSheetOpen(false)}
        pushOverlayLayer={pushOverlayLayer}
      >
        {situationNode(
          <button
            type="button"
            className="pier-cap-icon-close"
            data-testid="captain-mobile-sheet-close"
            aria-label={copy.settingsClose}
            onClick={() => setMobileSheetOpen(false)}
          >
            ×
          </button>,
        )}
      </MobileSheet>

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        pushOverlayLayer={pushOverlayLayer}
        copy={copy}
        locale={locale}
        theme={theme}
        captains={state.captains}
        activeCaptain={state.activeCaptain}
        defaultCaptainId={state.defaultCaptainId}
        inboxItems={state.inboxItems}
        routes={state.routes}
        policies={state.policies}
        runtimes={runtimes}
        onUpdateExclusion={handleUpdateExclusion}
        onUpsertPolicy={async (key, val) => {
          await state.upsertPolicy(key, val);
          state.showToast(copy.toastPolicySaved);
        }}
        onDeletePolicy={state.deletePolicy}
        onCreateCaptain={handleStartCaptain}
        onDeleteCaptain={async (id) => {
          await state.deleteCaptain(id);
          state.showToast(copy.toastCaptainDeleted);
        }}
      />

      {fallbackPreviewSessionId && sdkClient ? (
        <PierSessionOverlay
          open
          sessionId={fallbackPreviewSessionId}
          client={sdkClient}
          pushOverlayLayer={pushOverlayLayer}
          theme={theme}
          locale={locale}
          closeOnBackdrop
          onClose={() => setFallbackPreviewSessionId(null)}
        />
      ) : null}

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
