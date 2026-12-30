import { PluginProvider } from './plugin-host.ts';
import { Activity, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type PierClient, PierClientError } from '@ai-pier/sdk';
import { UserBubbleMarkdown, useWorkspaceAccess } from '@ai-pier/react/shell';
import { duringMaintenance, type ToolBodyRef } from '@ai-pier/core';
import { createPierLifecycle, visiblePierData } from '@ai-pier/sdk/lifecycle';
import { usePierEvents } from './usePierEvents.ts';
import { pierCacheScope } from './pier-cache.ts';
import { AccessGate } from './AccessGate.tsx';
import type { ManagerTab } from './PluginManager.tsx';
import { CommandBar } from './CommandBar.tsx';
import { useWorkspacePalette } from './CommandPalette.tsx';
import { Sidebar } from './Sidebar.tsx';
import type { ShowcaseStepSpec } from './docs-site/showcase/showcase-scenarios.ts';
import {
  prewarmNewSession,
  prewarmSessionThreadPane,
  useIdleThreadPrewarm,
} from './workspace/lazy-views.ts';
import { useLocale } from './i18n.tsx';
import { useEditorMarkdown, useSendMode, type ThemeMode } from './orchestration.ts';
import { navigate } from './environment.ts';
import { WorkspaceTopBanners } from './workspace/WorkspaceTopBanners.tsx';
import type { DemoSource } from './SessionThreadPane.tsx';
import { ReadingCoordinatorContext } from './workspace/reading-coordinator.ts';
import { useWorkspaceStateSync } from './workspace/useWorkspaceStateSync.ts';
import { useSidePaneTabs } from './useSidePaneTabs.ts';
import { useWorkspaceNavigation } from './useWorkspaceNavigation.ts';
import { useMobileOverlay } from './mobile/useMobileNavStack.ts';
import {
  useSidePaneNavigation,
  useWorkspaceModalOverlays,
} from './mobile/useSidePaneNavigation.ts';
import { MobileChrome } from './mobile/MobileChrome.tsx';
import { PullToRefreshIndicator } from './mobile/PullToRefreshIndicator.tsx';
import { useAttentionTriage } from './mobile/useAttentionTriage.ts';
import { useWorkspacePullRefresh } from './mobile/useWorkspacePullRefresh.ts';
import { useWorkspacePermissionDefault } from './useWorkspacePermissionDefault.ts';
import { catalogNotices, connectionBannerKind } from './workspace/catalog-notices.ts';
import { DemoControls } from './workspace/DemoControls.tsx';
import {
  invalidateWorkspaceMetadataOnReconnect,
  useCatalogRevisionDeviceRefresh,
  useProviderLabels,
} from './workspace/device-queries.ts';
import { PluginWorkspaceViewOutlet } from './workspace/PluginWorkspaceViewOutlet.tsx';
import { WorkspaceBuiltinPages } from './workspace/WorkspaceBuiltinPages.tsx';
import { WorkspaceConsolePane } from './workspace/WorkspaceConsolePane.tsx';
import { WorkspaceDialogs } from './workspace/WorkspaceDialogs.tsx';
import { WorkspaceSidePane } from './workspace/WorkspaceSidePane.tsx';
import {
  buildOpenNewSessionSeed,
  newSessionKey,
  resolveWorkspaceViewNavigation,
  useWorkspaceAuthCleanup,
  useWorkspaceComposeVisible,
  useWorkspaceDocumentTitle,
  useWorkspacePwaInstallDialog,
  type OpenNewSessionInput,
} from './workspace/workspace-view-helpers.ts';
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
  const workspacePermission = useWorkspacePermissionDefault(api, !demo && confirmedAdmin);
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
  } = usePierEvents(lifecycle, api, {
    onReconnect: () => invalidateWorkspaceMetadataOnReconnect(cache),
  });
  const catalog = useQuery(lifecycle.catalogOptions());
  const unauthorized = catalog.error instanceof PierClientError && catalog.error.status === 401;
  const isDemo = Boolean(demo);
  const { readingCoordinator, dismissals, attentionError, dismissAttention, restoreAttention } =
    useWorkspaceStateSync({ api, eventStream, demo: isDemo, disconnected, unauthorized });
  const refreshCatalog = useMutation({
    mutationFn: () => api.refreshCatalog(),
    onSuccess: () => cache.invalidateQueries({ queryKey: lifecycle.keys.catalog }),
  });
  const catalogData = visiblePierData(catalog.data, catalog.error);
  const sessions = catalogData?.sessions ?? [];

  useCatalogRevisionDeviceRefresh(cache, catalogData?.catalog?.revision, catalogData?.sessions);

  const [activeShowcaseStepOverride, setActiveShowcaseStepOverride] = useState<
    ShowcaseStepSpec['id'] | undefined
  >(undefined);
  const providerLabels = useProviderLabels(api);
  const palette = useWorkspacePalette();
  const {
    sidePaneEntries,
    activeSideTabId,
    visitOrder,
    selectSideTab,
    activePane,
    setActivePane,
    openArtifactTab,
    openSessionSideTab,
    openPluginSideTab,
    closeSideTab,
    closeSidePane,
    stepBackSidePane,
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
  const showCompose = useWorkspaceComposeVisible(isMobileViewport, mobileLayer);
  const modals = useWorkspaceModalOverlays();
  const { installDialog, openInstallDialog, closeInstallDialog } = useWorkspacePwaInstallDialog({
    demo: Boolean(demo),
    canPrompt: !demo && catalog.isSuccess && !unauthorized && !modals.anyModalOpen,
  });
  useMobileOverlay(Boolean(installDialog), 'install', closeInstallDialog);
  const navigateView = (next: string, tab: ManagerTab = 'plugins') => {
    const resolved = resolveWorkspaceViewNavigation(next, tab);
    if (resolved.managerTab) setManagerTab(resolved.managerTab);
    selectView(resolved.view);
  };
  const attentionTriage = useAttentionTriage(sessions, dismissals, selectView);
  const { pushDrawerSheetOverlay } = useSidePaneNavigation({
    open: sidePaneOpen,
    isMobileViewport,
    visitDepth: visitOrder.length,
    onStepBack: stepBackSidePane,
  });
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
  useWorkspaceAuthCleanup(unauthorized);
  useWorkspaceDocumentTitle({
    demo: Boolean(demo),
    isEn,
    view,
    selectedTitle: selectedSession?.title,
  });
  const refresh = () => {
    if (!refreshCatalog.isPending) refreshCatalog.mutate();
    setManualRefreshEpoch((n) => n + 1);
    if (selected) void cache.invalidateQueries({ queryKey: lifecycle.keys.session(selected) });
  };
  const handleConnectionRetry = () => {
    retryConnection();
    refresh();
  };
  const openNewSession = (opts?: OpenNewSessionInput) => {
    if (opts?.loadFromHomeDraft) setHomeResetKey((n) => n + 1);
    openNewSessionHome(
      buildOpenNewSessionSeed(opts, sessionCreationContext(opts?.sourceSessionId), selected),
    );
  };
  const catalogLoaded = catalog.data !== undefined;
  useIdleThreadPrewarm(catalogLoaded);
  const inSessionThread =
    view === 'console' && Boolean(selected) && (!isMobileViewport || mobileLayer === 'detail');
  const previewOrOpenSession = (targetSessionId: string) => {
    if (!targetSessionId) return;
    if (!inSessionThread) return openInConsole(targetSessionId);
    if (targetSessionId === selected) return setActivePane('main');
    openSessionSideTab(targetSessionId);
  };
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
      modals.closeModalOverlays();
      if (installDialog) closeInstallDialog();
    },
    selectSession: openInConsole,
    previewSession: inSessionThread ? previewOrOpenSession : undefined,
    openNewSession,
  });

  const workspaceVisible = view === 'console' && mobileLayer !== 'list' && mobileLayer !== 'more';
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

  const sidePaneElement = (
    <WorkspaceSidePane
      open={sidePaneOpen}
      entries={sidePaneEntries}
      activeTabId={activeSideTabId}
      api={api}
      sessions={sessions}
      currentSession={selectedSession}
      locale={locale}
      isEn={isEn}
      theme={theme}
      sendMode={sendMode.mode}
      onChangeSendMode={sendMode.change}
      editorMarkdown={editorMarkdown.enabled}
      lifecycle={lifecycle}
      toolBodyLoader={toolBodyLoader}
      catalogData={catalogData}
      providerLabels={providerLabels}
      dismissals={dismissals}
      onDismissAttention={dismissAttention}
      disconnected={disconnected && !duringMaintenance(maintenance)}
      onRefresh={refresh}
      demo={demo}
      onShare={demo ? undefined : modals.setShareTarget}
      onCommands={palette.open}
      onManageProviders={() => modals.setShowProviders(true)}
      onPreviewSession={openSessionSideTab}
      onOpenFile={openArtifactTab}
      onOpenInConsole={openInConsole}
      workspaceVisible={workspaceVisible}
      activePane={activePane}
      onSelectTab={selectSideTab}
      onCloseTab={closeSideTab}
      onBack={stepBackSidePane}
      onClose={closeSidePane}
      pushOverlayLayer={pushDrawerSheetOverlay}
      onUpdateArtifact={updateArtifactTab}
      onActivateSidePane={() => setActivePane('side-pane')}
      onSwitchRuntime={openSwitchRuntimeSeed}
    />
  );

  return (
    <ReadingCoordinatorContext.Provider value={readingCoordinator}>
      <UserBubbleMarkdown.Provider value={editorMarkdown.enabled}>
        <PluginProvider
          api={api}
          eventStream={eventStream}
          builtinPlugins={demo?.builtinPlugins}
          activeView={view}
          state={{
            sessions,
            selectedSessionId: selected,
            catalogRevision:
              catalogData?.catalog?.revision !== undefined || manualRefreshEpoch > 0
                ? (catalogData?.catalog?.revision ?? 0) + manualRefreshEpoch
                : undefined,
            manualRefreshEpoch,
            newSessionEpoch: creationSeedKey,
            dismissals,
            disconnected,
            principalRole,
            consoleActive: workspaceVisible,
          }}
          actions={{
            selectSession: openInConsole,
            previewSession: previewOrOpenSession,
            refreshCatalog: refresh,
            openSidePaneTab: openPluginSideTab,
            openWorkspaceView: navigateView,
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
                onOpenDevices={() => modals.setShowDevices(true)}
                onOpenProviders={() => modals.setShowProviders(true)}
              />
            )}

            <div className="app-main">
              <WorkspaceTopBanners
                api={api}
                demo={demo}
                confirmedAdmin={confirmedAdmin}
                showPermissionPrompt={
                  !demo &&
                  confirmedAdmin &&
                  view === 'console' &&
                  (isMobileViewport ? mobileLayer === 'list' : !selected)
                }
                view={view}
                selected={selected}
                disconnected={disconnected}
                bannerKind={bannerKind}
                repeatedFailure={repeatedFailure}
                authorizationFailed={authorizationFailed}
                maintenance={maintenance}
                onRetry={handleConnectionRetry}
                workspacePermission={workspacePermission}
                onOpenSettings={() => navigateView('settings')}
                activeShowcaseStepOverride={activeShowcaseStepOverride}
                onSelectShowcaseStep={handleSelectShowcaseStep}
                onOpenProtocol={() => modals.setShowProtocol(true)}
              />

              <WorkspaceBuiltinPages
                view={view}
                api={api}
                managerTab={managerTab}
                isAdmin={isAdmin}
                isEn={isEn}
                demo={Boolean(demo)}
                theme={theme}
                onToggleTheme={onToggleTheme}
                sendMode={sendMode}
                editorMarkdown={editorMarkdown}
                workspacePermission={workspacePermission}
                onBackToConsole={() =>
                  history.state?.fromWorkspace || history.state?.pierBelow === 'list'
                    ? history.back()
                    : selectView('console')
                }
                onOpenPlugins={() => navigateView('plugins')}
              />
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
                    <WorkspaceConsolePane
                      selected={selected}
                      showCompose={showCompose}
                      newSessionKeyValue={newSessionKey(
                        homeResetKey,
                        creationSeedKey,
                        creationSeed?.text,
                      )}
                      threadProps={{
                        api,
                        sendMode: sendMode.mode,
                        onChangeSendMode: sendMode.change,
                        editorMarkdown: editorMarkdown.enabled,
                        deferRichEditor: !workspaceVisible,
                        theme,
                        lifecycle,
                        toolBodyLoader,
                        selected: selected ?? '',
                        catalogSessions: sessions,
                        catalogData,
                        providerLabels,
                        dismissals,
                        onDismissAttention: dismissAttention,
                        disconnected: disconnected && !duringMaintenance(maintenance),
                        onRefresh: refresh,
                        demo,
                        onShare: demo ? undefined : modals.setShareTarget,
                        onCommands: palette.open,
                        onNewChat: newChat,
                        onManageProviders: () => modals.setShowProviders(true),
                        onPreviewSession: openSessionSideTab,
                        onOpenFile: openArtifactTab,
                        paneActive: workspaceVisible && mainShortcutsActive,
                        shortcutsActive: workspaceVisible && mainShortcutsActive,
                        onActivatePane: () => setActivePane('main'),
                        initialHandoff: createdHandoff,
                        onClearHandoff: clearCreatedHandoff,
                        onOpenSidebar: backToList,
                        sidePanePluginMenu: {
                          openEntries: sidePaneEntries,
                          activeTabId: activeSideTabId,
                          onOpenPluginTab: openPluginSideTab,
                        },
                        onSwitchRuntime: openSwitchRuntimeSeed,
                      }}
                      newSessionProps={{
                        mode: 'home',
                        seedNonce: creationSeedKey,
                        client: api,
                        sessions,
                        editorMarkdown: editorMarkdown.enabled,
                        deferRichEditor: !workspaceVisible,
                        demo: !!demo,
                        initialPreset: creationPreset,
                        initialDeviceId: creationSeed?.deviceId,
                        initialAgent: creationSeed?.agent,
                        preferredAgent: creationSeed?.preferredAgent,
                        preferredPermissionMode: creationSeed?.preferredPermissionMode,
                        initialText: creationSeed?.text,
                        initialPluginData: creationSeed?.pluginData,
                        standalone: creationSeed?.standalone,
                        initialCwd: creationSeed?.cwd,
                        sourceSessionId: creationSeed?.sourceSessionId,
                        lineageKind: creationSeed?.lineageKind,
                        preserveForm: creationSeed?.preserveForm,
                        onManageProviders: () => modals.setShowProviders(true),
                        onOpenSidebar: backToList,
                        onCreated: onSessionCreated,
                      }}
                    />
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
                  onPreviewSession={openSessionSideTab}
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
              onOpenOverlay={modals.openMobileOverlay}
            />

            <WorkspaceDialogs
              api={api}
              isAdmin={isAdmin}
              shareTarget={modals.shareTarget}
              onCloseShare={() => modals.setShareTarget(null)}
              showProtocol={modals.showProtocol}
              onCloseProtocol={() => modals.setShowProtocol(false)}
              showDevices={modals.showDevices}
              onCloseDevices={() => modals.setShowDevices(false)}
              installDialog={installDialog}
              onOpenInstallGuide={openInstallDialog}
              onCloseInstall={closeInstallDialog}
              showProviders={modals.showProviders}
              onCloseProviders={() => modals.setShowProviders(false)}
            />
            <CoordinatorAssistToast
              notice={coordinatorAssist.notice}
              isEn={isEn}
              onDismiss={coordinatorAssist.dismissNotice}
            />
          </div>
        </PluginProvider>
      </UserBubbleMarkdown.Provider>
    </ReadingCoordinatorContext.Provider>
  );
}
