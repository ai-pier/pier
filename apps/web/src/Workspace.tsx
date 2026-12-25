import { PluginProvider } from './plugin-host.ts';
import { Activity, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type PierClient, PierClientError } from '@ai-pier/sdk';
import { UserBubbleMarkdown, useWorkspaceAccess } from '@ai-pier/react/shell';
import { duringMaintenance, type Session, type ToolBodyRef } from '@ai-pier/core';
import { createPierLifecycle, visiblePierData } from '@ai-pier/sdk/lifecycle';
import { usePierEvents } from './usePierEvents.ts';
import { pierCacheScope } from './pier-cache.ts';
import { AccessGate } from './AccessGate.tsx';
import type { ManagerTab } from './PluginManager.tsx';
import {
  consumeInstallUrlIntent,
  dismissTrustedCert,
  type PwaInstallTarget,
  usePwaInstall,
} from './pwa-install.ts';
import { CommandBar } from './CommandBar.tsx';
import { useWorkspacePalette } from './CommandPalette.tsx';
import { Sidebar } from './Sidebar.tsx';
import { ThreadSkeleton } from './ThreadSkeleton.tsx';
import type { ShowcaseStepSpec } from './docs-site/showcase/showcase-scenarios.ts';
import {
  NewSession,
  PluginManager,
  prewarmNewSession,
  prewarmSessionThreadPane,
  SessionThreadPane,
  SettingsPage,
  ShowcaseGuide,
  SidePaneHost,
  useIdleThreadPrewarm,
} from './workspace/lazy-views.ts';
import { useLocale } from './i18n.tsx';
import { useEditorMarkdown, useSendMode, type ThemeMode } from './orchestration.ts';
import { navigate, readToken, forgetPasswordSession } from './environment.ts';
import { ConnectionBanner } from './ConnectionBanner.tsx';
import { AutoUpdateCountdownBanner } from './AutoUpdateCountdownBanner.tsx';
import type { DemoSource } from './SessionThreadPane.tsx';
import { useAttentionDismissals } from './useAttentionDismissals.ts';
import { useSidePaneTabs } from './useSidePaneTabs.ts';
import { useWorkspaceNavigation } from './useWorkspaceNavigation.ts';
import { useMobileOverlay } from './mobile/useMobileNavStack.ts';
import { MobileChrome } from './mobile/MobileChrome.tsx';
import { PullToRefreshIndicator } from './mobile/PullToRefreshIndicator.tsx';
import { useAttentionTriage } from './mobile/useAttentionTriage.ts';
import { useWorkspacePullRefresh } from './mobile/useWorkspacePullRefresh.ts';
import { useWorkspacePermissionDefault } from './useWorkspacePermissionDefault.ts';
import { catalogNotices, connectionBannerKind } from './workspace/catalog-notices.ts';
import { DemoControls } from './workspace/DemoControls.tsx';
import { useCatalogRevisionDeviceRefresh } from './workspace/device-queries.ts';
import { PluginWorkspaceViewOutlet } from './workspace/PluginWorkspaceViewOutlet.tsx';
import { WorkspaceDialogs } from './workspace/WorkspaceDialogs.tsx';
import { CoordinatorAssistToast, useCoordinatorAssist } from './workspace/coordinator-assist.tsx';

export function Workspace({
  api,
  onGranted,
  theme,
  onToggleTheme,
  demo,
}: {
  api: PierClient;
  onGranted(token: string): void;
  theme: ThemeMode;
  onToggleTheme(): void;
  demo?: DemoSource;
}) {
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const access = useWorkspaceAccess(api);
  const principalRole = access.ready
    ? access.isAdmin
      ? ('admin' as const)
      : ('user' as const)
    : undefined;
  const isAdmin = principalRole !== 'user';
  const confirmedAdmin = access.ready && access.isAdmin;
  const sendMode = useSendMode();
  const editorMarkdown = useEditorMarkdown();
  const workspacePermission = useWorkspacePermissionDefault(api);
  const lifecycle = useMemo(
    () => createPierLifecycle(api, cache, { scope: pierCacheScope }),
    [api, cache],
  );
  const toolBodyLoader = useMemo(
    () => ({
      readToolBody: (id: string, ref: ToolBodyRef) =>
        cache.fetchQuery(lifecycle.toolBodyOptions(id, ref)),
    }),
    [cache, lifecycle],
  );
  const {
    status,
    disconnected,
    retry: retryConnection,
    maintenance,
    repeatedFailure,
    authorizationFailed,
    eventStream,
  } = usePierEvents(lifecycle, api);
  const catalog = useQuery(lifecycle.catalogOptions());
  const unauthorized = catalog.error instanceof PierClientError && catalog.error.status === 401;
  const refreshCatalog = useMutation({
    mutationFn: () => api.refreshCatalog(),
    onSuccess: () => cache.invalidateQueries({ queryKey: lifecycle.keys.catalog }),
  });
  const catalogData = visiblePierData(catalog.data, catalog.error);
  const sessions = catalogData?.sessions ?? [];

  useCatalogRevisionDeviceRefresh(cache, catalogData?.catalog?.revision, catalogData?.sessions);

  const [showDevices, setShowDevices] = useState(false);
  const [installDialog, setInstallDialog] = useState<PwaInstallTarget | null>(null);
  const [showProviders, setShowProviders] = useState(false);
  const [showProtocol, setShowProtocol] = useState(false);
  const [activeShowcaseStepOverride, setActiveShowcaseStepOverride] = useState<
    ShowcaseStepSpec['id'] | undefined
  >(undefined);
  const providersQuery = useQuery({
    queryKey: ['providers'],
    queryFn: ({ signal }) => api.providers({ signal }),
    retry: false,
  });
  const providerLabels = useMemo(
    () => new Map((providersQuery.data ?? []).map((p) => [p.id, p.label])),
    [providersQuery.data],
  );
  const { dismissals, attentionError, dismissAttention, restoreAttention } = useAttentionDismissals(
    api,
    Boolean(demo),
  );
  const [shareTarget, setShareTarget] = useState<Session | null>(null);
  const palette = useWorkspacePalette();
  const {
    sidePaneEntries,
    activeSideTabId,
    setActiveSideTabId,
    activePane,
    setActivePane,
    openArtifactTab,
    openSessionSideTab,
    openPluginSideTab,
    closeSideTab,
    closeSidePane,
    updateArtifactTab,
    sidePaneOpen,
    mainShortcutsActive,
  } = useSidePaneTabs(sessions);
  const [managerTab, setManagerTab] = useState<ManagerTab>('plugins');
  const [sidebarScrollEl, setSidebarScrollEl] = useState<HTMLDivElement | null>(null);
  const [manualRefreshEpoch, setManualRefreshEpoch] = useState(0);
  const [homeResetKey, setHomeResetKey] = useState(0);

  const {
    view,
    selectView,
    isMobileViewport,
    mobileLayer,
    backToList,
    openMobileConsole,
    openMobileMore,
    selected,
    selectedSession,
    creationSeed,
    creationSeedKey,
    creationPreset,
    createdHandoff,
    clearCreatedHandoff,
    openNewSessionHome,
    openSwitchRuntimeSeed,
    sessionCreationContext,
    openInConsole,
    onSessionCreated,
  } = useWorkspaceNavigation({ demo, sessions, lifecycle, closeSidePane, closeSideTab });
  const newChat = () => openNewSessionHome(sessionCreationContext());
  const [composeMounted, setComposeMounted] = useState(
    () => !isMobileViewport || mobileLayer === 'compose',
  );
  const showCompose = composeMounted || !isMobileViewport || mobileLayer === 'compose';
  useEffect(() => {
    if (showCompose && !composeMounted) setComposeMounted(true);
  }, [showCompose, composeMounted]);
  const pwa = usePwaInstall({ disabled: Boolean(demo) });
  const autoPromptedInstallRef = useRef(false);
  const canPromptInstall =
    !demo &&
    catalog.isSuccess &&
    !unauthorized &&
    !installDialog &&
    !showDevices &&
    !showProviders &&
    !showProtocol &&
    !shareTarget;
  useEffect(() => {
    if (!canPromptInstall || autoPromptedInstallRef.current) return;
    const fromUrl = consumeInstallUrlIntent();
    if (pwa.status === 'installed' || pwa.status === 'unavailable') return;
    if (fromUrl || (pwa.justTrustedCert && pwa.status !== 'cert-untrusted')) {
      autoPromptedInstallRef.current = true;
      setInstallDialog('local');
    }
  }, [canPromptInstall, pwa.status, pwa.justTrustedCert]);
  const openInstallDialog = (target: PwaInstallTarget = 'local') => setInstallDialog(target);
  const closeInstallDialog = () => {
    if (pwa.justTrustedCert) dismissTrustedCert();
    setInstallDialog(null);
  };
  const navigateView = (next: string, tab: ManagerTab = 'plugins') => {
    if (next === 'plugins') setManagerTab(tab);
    selectView(next);
  };
  const attentionTriage = useAttentionTriage(sessions, dismissals, selectView);
  useMobileOverlay(Boolean(shareTarget), 'share', () => setShareTarget(null));
  useMobileOverlay(showProtocol, 'protocol', () => setShowProtocol(false));
  useMobileOverlay(showDevices, 'devices', () => setShowDevices(false));
  useMobileOverlay(Boolean(installDialog), 'install', closeInstallDialog);
  useMobileOverlay(showProviders, 'providers', () => setShowProviders(false));
  const pullRefreshEnabled = isMobileViewport && view === 'console' && mobileLayer === 'list';
  const pullRefreshState = useWorkspacePullRefresh({
    api,
    cache,
    lifecycle,
    scrollElement: sidebarScrollEl,
    enabled: pullRefreshEnabled,
    disconnected,
    retryConnection,
    selected,
    onBumpPluginRefresh: () => setManualRefreshEpoch((n) => n + 1),
  });
  useEffect(() => {
    if (unauthorized) {
      const token = readToken();
      if (token) forgetPasswordSession(token);
    }
  }, [unauthorized]);

  useEffect(() => {
    if (demo) return;
    if (view === 'settings') {
      document.title = isEn ? 'Settings · AI Pier' : '设置 · AI Pier';
      return;
    }
    if (view === 'plugins') {
      document.title = isEn ? 'Plugins · AI Pier' : '插件管理 · AI Pier';
      return;
    }
    const sessionTitle = selectedSession?.title?.trim();
    if (view === 'console' && sessionTitle) {
      const clamped = sessionTitle.length > 60 ? `${sessionTitle.slice(0, 59)}…` : sessionTitle;
      document.title = `${clamped} · AI Pier`;
      return;
    }
    document.title = isEn ? 'AI Pier' : 'Pier · Agent 指挥作战工作台';
  }, [demo, isEn, selectedSession?.title, view]);

  const refresh = () => {
    if (!refreshCatalog.isPending) refreshCatalog.mutate();
    setManualRefreshEpoch((n) => n + 1);
    if (selected) void cache.invalidateQueries({ queryKey: lifecycle.keys.session(selected) });
  };
  const handleConnectionRetry = () => {
    retryConnection();
    refresh();
  };
  const openMobileOverlay = (kind: 'devices' | 'providers') =>
    kind === 'devices' ? setShowDevices(true) : setShowProviders(true);

  const openNewSession = (opts?: {
    pluginData?: Record<string, unknown>;
    titleHint?: string;
    initialText?: string;
    enableMcp?: boolean;
    sourceSessionId?: string;
    deviceId?: string;
    loadFromHomeDraft?: boolean;
  }) => {
    const sourceContext = sessionCreationContext(opts?.sourceSessionId);
    const forceDevice = opts?.deviceId !== undefined;
    const preserveForm =
      !forceDevice && !opts?.loadFromHomeDraft && !opts?.sourceSessionId && !selected;
    if (opts?.loadFromHomeDraft) setHomeResetKey((n) => n + 1);
    openNewSessionHome({
      ...(sourceContext ?? {}),
      ...(forceDevice ? { deviceId: opts.deviceId } : {}),
      pluginData: opts?.pluginData,
      text: opts?.loadFromHomeDraft ? undefined : (opts?.initialText ?? opts?.titleHint),
      enableMcp: opts?.enableMcp,
      ...(opts?.sourceSessionId && { sourceSessionId: opts.sourceSessionId }),
      preserveForm,
    });
  };

  const catalogLoaded = catalog.data !== undefined;
  useIdleThreadPrewarm(catalogLoaded);
  const coordinatorAssist = useCoordinatorAssist({
    api,
    cache,
    lifecycle,
    sessions,
    catalogLoaded,
    selectedSessionId: selected,
    demo: Boolean(demo),
    locale,
    isEn,
    closeOverlays: () => {
      setShareTarget(null);
      setShowProtocol(false);
      setShowDevices(false);
      setShowProviders(false);
      if (installDialog) closeInstallDialog();
      if (isMobileViewport) closeSidePane();
    },
    selectSession: openInConsole,
    openNewSession,
  });

  if (unauthorized) return <AccessGate message="当前标签页的授权已失效。" onGranted={onGranted} />;

  const bannerKind = connectionBannerKind(status, maintenance);
  const { sidebarFailure, sidebarNotice } = catalogNotices({
    failure: catalog.error ?? refreshCatalog.error,
    hasCatalogData: Boolean(catalogData),
    hasSessions: sessions.length > 0,
    disconnected,
    refreshState: catalogData?.catalog?.refreshState,
    isEn,
  });

  const handleSelectShowcaseStep = (step: ShowcaseStepSpec) => {
    setActiveShowcaseStepOverride(step.explicitActive ? step.id : undefined);
    demo?.onSelectShowcaseStep?.(step.id);
    if (step.targetView !== 'console') return selectView(step.targetView);
    if (step.targetSessionId) navigate(step.targetSessionId);
    selectView('console');
  };

  const demoControls = demo && (
    <DemoControls
      demo={demo}
      retry={retryConnection}
      disconnected={disconnected}
      selected={selected}
      lifecycle={lifecycle}
    />
  );

  const workspaceVisible = view === 'console' && mobileLayer !== 'list' && mobileLayer !== 'more';

  const sidePaneElement =
    sidePaneOpen && sidePaneEntries.length > 0 ? (
      <Suspense fallback={null}>
        <SidePaneHost
          open={sidePaneOpen}
          entries={sidePaneEntries}
          activeTabId={activeSideTabId}
          api={api}
          sessions={sessions}
          currentSession={selectedSession}
          locale={locale}
          theme={theme}
          onSelectTab={(tabId) => {
            setActiveSideTabId(tabId);
            setActivePane('side-pane');
          }}
          onCloseTab={closeSideTab}
          onClose={closeSidePane}
          onUpdateArtifact={updateArtifactTab}
          onOpenFile={openArtifactTab}
          onOpenInConsole={openInConsole}
          onActivatePane={() => setActivePane('side-pane')}
          renderSessionPane={(sessionId, isActive) => (
            <Suspense fallback={<ThreadSkeleton withHeader />}>
              <SessionThreadPane
                api={api}
                sendMode={sendMode.mode}
                editorMarkdown={editorMarkdown.enabled}
                theme={theme}
                lifecycle={lifecycle}
                toolBodyLoader={toolBodyLoader}
                selected={sessionId}
                catalogSessions={sessions}
                catalogData={catalogData}
                providerLabels={providerLabels}
                dismissals={dismissals}
                onDismissAttention={dismissAttention}
                disconnected={disconnected && !duringMaintenance(maintenance)}
                onRefresh={refresh}
                demo={demo}
                onShare={demo ? undefined : setShareTarget}
                onCommands={palette.open}
                onManageProviders={() => setShowProviders(true)}
                onPreviewSession={openSessionSideTab}
                onOpenFile={openArtifactTab}
                paneActive={workspaceVisible && isActive && activePane === 'side-pane'}
                shortcutsActive={workspaceVisible && activePane === 'side-pane' && isActive}
                onActivatePane={() => setActivePane('side-pane')}
                ariaLabel={isEn ? 'Side Peer Session' : '旁路对照会话'}
                onSwitchRuntime={openSwitchRuntimeSeed}
              />
            </Suspense>
          )}
        />
      </Suspense>
    ) : null;

  return (
    <UserBubbleMarkdown.Provider value={editorMarkdown.enabled}>
      <PluginProvider
        api={api}
        eventStream={eventStream}
        builtinPlugins={demo?.builtinPlugins}
        state={{
          sessions,
          selectedSessionId: selected,
          catalogRevision:
            catalogData?.catalog?.revision !== undefined || manualRefreshEpoch > 0
              ? (catalogData?.catalog?.revision ?? 0) + manualRefreshEpoch
              : undefined,
          manualRefreshEpoch,
          dismissals,
          disconnected,
          principalRole,
        }}
        actions={{
          selectSession: openInConsole,
          refreshCatalog: refresh,
          openSidePaneTab: openPluginSideTab,
          openWorkspaceView: selectView,
          openNewSession,
          configureWithCoordinator: coordinatorAssist.configureWithCoordinator,
        }}
      >
        <div className="app-frame" data-mobile-layer={mobileLayer}>
          {!isMobileViewport && view !== 'settings' && (
            <CommandBar
              palette={palette}
              api={confirmedAdmin ? api : undefined}
              view={view}
              onChangeView={navigateView}
              onOpenInstallGuide={openInstallDialog}
              onOpenSession={openInConsole}
              sessions={sessions}
              dismissals={dismissals}
              demo={!!demo}
              theme={theme}
              onToggleTheme={onToggleTheme}
              onOpenDevices={() => setShowDevices(true)}
              onOpenProviders={() => setShowProviders(true)}
            />
          )}

          <div className="app-main">
            {bannerKind && (
              <ConnectionBanner
                kind={bannerKind}
                certificateClient={!demo && repeatedFailure ? api : undefined}
                authorizationFailed={authorizationFailed}
                maintenance={maintenance}
                onRetry={bannerKind === 'maintenance' ? undefined : handleConnectionRetry}
              />
            )}
            {!demo && confirmedAdmin && <AutoUpdateCountdownBanner api={api} />}
            {demo && view !== 'settings' && (
              <Suspense fallback={null}>
                <ShowcaseGuide
                  view={view}
                  selectedSessionId={selected}
                  activeStepOverride={view === 'console' ? activeShowcaseStepOverride : undefined}
                  onSelectStep={handleSelectShowcaseStep}
                  onOpenProtocol={() => setShowProtocol(true)}
                />
              </Suspense>
            )}

            {view === 'plugins' && (
              <main className="workspace-page" aria-label={isEn ? 'Plugins' : '插件管理'}>
                <div className="page-content">
                  <h1>{isEn ? 'Plugins' : '插件管理'}</h1>
                  <Suspense fallback={null}>
                    <PluginManager api={api} initialTab={managerTab} isAdmin={isAdmin} />
                  </Suspense>
                </div>
              </main>
            )}
            {view === 'settings' && (
              <Suspense fallback={null}>
                <SettingsPage
                  client={api}
                  sendMode={sendMode}
                  editorMarkdown={editorMarkdown}
                  theme={theme}
                  onToggleTheme={onToggleTheme}
                  onBack={() =>
                    history.state?.fromWorkspace || history.state?.pierBelow === 'list'
                      ? history.back()
                      : selectView('console')
                  }
                  onOpenPlugins={() => navigateView('plugins')}
                  workspacePermission={workspacePermission}
                  isAdmin={isAdmin}
                  showAutoUpdate={!demo}
                />
              </Suspense>
            )}
            <Activity mode={view === 'console' ? 'visible' : 'hidden'}>
              <div
                className={`shell${selected ? ' has-selection' : ''}${sidePaneOpen ? ' has-side-pane' : ''}`}
              >
                <Sidebar
                  client={api}
                  view={view}
                  onChangeView={navigateView}
                  onOpenCommandBar={palette.open}
                  sessions={sessions}
                  selectedSessionId={selected}
                  onSelectSession={navigate}
                  onPrewarmSession={prewarmSessionThreadPane}
                  issues={catalogData?.issues ?? []}
                  loading={catalog.isPending}
                  failure={sidebarFailure}
                  notice={sidebarNotice}
                  onRefresh={refresh}
                  refreshing={refreshCatalog.isPending}
                  onNewSession={newChat}
                  providerLabels={providerLabels}
                  dismissals={dismissals}
                  attentionError={attentionError}
                  onDismissAttention={dismissAttention}
                  onRestoreAttention={restoreAttention}
                  allowRename={!demo}
                  allowArchive={!demo}
                  heading={demo ? (isEn ? 'Sessions' : '样板间会话') : undefined}
                  footerExtra={demoControls}
                  forcedTriage={attentionTriage.forcedTriage}
                  onClearForcedTriage={attentionTriage.clearForcedTriage}
                  onOpenSourceGuidance={() => navigateView('plugins', 'runtimes')}
                  scrollContainerRef={setSidebarScrollEl}
                  beforeScroll={
                    isMobileViewport ? (
                      <PullToRefreshIndicator state={pullRefreshState} locale={locale} />
                    ) : undefined
                  }
                />
                <div className="shell-workspace">
                  {selected ? (
                    <Suspense fallback={<ThreadSkeleton withHeader />}>
                      <SessionThreadPane
                        api={api}
                        sendMode={sendMode.mode}
                        editorMarkdown={editorMarkdown.enabled}
                        deferRichEditor={!workspaceVisible}
                        theme={theme}
                        lifecycle={lifecycle}
                        toolBodyLoader={toolBodyLoader}
                        selected={selected}
                        catalogSessions={sessions}
                        catalogData={catalogData}
                        providerLabels={providerLabels}
                        dismissals={dismissals}
                        onDismissAttention={dismissAttention}
                        disconnected={disconnected && !duringMaintenance(maintenance)}
                        onRefresh={refresh}
                        demo={demo}
                        onShare={demo ? undefined : setShareTarget}
                        onCommands={palette.open}
                        onNewChat={newChat}
                        onManageProviders={() => setShowProviders(true)}
                        onPreviewSession={openSessionSideTab}
                        onOpenFile={openArtifactTab}
                        paneActive={workspaceVisible && mainShortcutsActive}
                        shortcutsActive={workspaceVisible && mainShortcutsActive}
                        onActivatePane={() => setActivePane('main')}
                        initialHandoff={createdHandoff}
                        onClearHandoff={clearCreatedHandoff}
                        onOpenSidebar={backToList}
                        sidePanePluginMenu={{
                          openEntries: sidePaneEntries,
                          activeTabId: activeSideTabId,
                          onOpenPluginTab: openPluginSideTab,
                        }}
                        onSwitchRuntime={openSwitchRuntimeSeed}
                      />
                    </Suspense>
                  ) : showCompose ? (
                    <Suspense fallback={<ThreadSkeleton variant="compose" />}>
                      <NewSession
                        key={homeResetKey}
                        mode="home"
                        seedNonce={creationSeedKey}
                        client={api}
                        sessions={sessions}
                        editorMarkdown={editorMarkdown.enabled}
                        deferRichEditor={!workspaceVisible}
                        demo={!!demo}
                        initialPreset={creationPreset}
                        initialDeviceId={creationSeed?.deviceId}
                        initialAgent={creationSeed?.agent}
                        preferredAgent={creationSeed?.preferredAgent}
                        preferredPermissionMode={creationSeed?.preferredPermissionMode}
                        initialText={creationSeed?.text}
                        initialPluginData={creationSeed?.pluginData}
                        initialCwd={creationSeed?.cwd}
                        sourceSessionId={creationSeed?.sourceSessionId}
                        lineageKind={creationSeed?.lineageKind}
                        preserveForm={creationSeed?.preserveForm}
                        onManageProviders={() => setShowProviders(true)}
                        onOpenSidebar={backToList}
                        onCreated={onSessionCreated}
                      />
                    </Suspense>
                  ) : null}
                  {sidePaneElement}
                </div>
              </div>
            </Activity>

            {view !== 'console' && view !== 'plugins' && view !== 'settings' && (
              <PluginWorkspaceViewOutlet
                viewKey={view}
                locale={locale}
                theme={theme}
                onSelectSession={openInConsole}
                onOpenSidePaneTab={openPluginSideTab}
                onNavigateView={navigateView}
                sidePaneElement={sidePaneElement}
              />
            )}
          </div>

          <MobileChrome
            palette={palette}
            view={view}
            sessions={sessions}
            dismissals={dismissals}
            api={api}
            demo={!!demo}
            theme={theme}
            onToggleTheme={onToggleTheme}
            onViewTap={navigateView}
            onOpenInstallGuide={openInstallDialog}
            onConsoleAttention={attentionTriage.jumpToAttention}
            onConsoleHome={openMobileConsole}
            onMoreTap={openMobileMore}
            onNewChat={newChat}
            onPrewarmNewSession={prewarmNewSession}
            onOpenSession={openInConsole}
            onOpenOverlay={openMobileOverlay}
          />

          <WorkspaceDialogs
            api={api}
            isAdmin={isAdmin}
            shareTarget={shareTarget}
            onCloseShare={() => setShareTarget(null)}
            showProtocol={showProtocol}
            onCloseProtocol={() => setShowProtocol(false)}
            showDevices={showDevices}
            onCloseDevices={() => setShowDevices(false)}
            installDialog={installDialog}
            onOpenInstallGuide={openInstallDialog}
            onCloseInstall={closeInstallDialog}
            showProviders={showProviders}
            onCloseProviders={() => setShowProviders(false)}
          />

          <CoordinatorAssistToast
            notice={coordinatorAssist.notice}
            isEn={isEn}
            onDismiss={coordinatorAssist.dismissNotice}
          />
        </div>
      </PluginProvider>
    </UserBubbleMarkdown.Provider>
  );
}
