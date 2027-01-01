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
import { useSessionGroups } from './session-groups/useSessionGroups.ts';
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
import { useHostSessionPortalRegistry } from './workspace/HostSessionPortalHost.tsx';
import { WorkspaceBuiltinPages } from './workspace/WorkspaceBuiltinPages.tsx';
import { WorkspaceConsolePane } from './workspace/WorkspaceConsolePane.tsx';
import { WorkspaceDialogs } from './workspace/WorkspaceDialogs.tsx';
import { WorkspaceSidePane } from './workspace/WorkspaceSidePane.tsx';
import { buildNewSessionHomeProps } from './thread-window/workspace-pane-props.ts';
import {
  buildOpenNewSessionSeed,
  newSessionKey,
  useWorkspaceAuthCleanup,
  useWorkspaceComposeVisible,
  useWorkspaceDocumentTitle,
  useWorkspaceManagerNavigation,
  useWorkspacePwaInstallDialog,
  type OpenNewSessionInput,
} from './workspace/workspace-view-helpers.ts';
import { CoordinatorAssistToast, useCoordinatorAssist } from './workspace/coordinator-assist.tsx';

export function Workspace({
  api,
  onGranted,
  onLoggedOut,
  theme,
  onToggleTheme,
  demo,
}: {
  api: PierClient;
  onGranted(token: string): void;
  onLoggedOut?: () => void;
  theme: ThemeMode;
  onToggleTheme(): void;
  demo?: DemoSource;
}) {
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const access = useWorkspaceAccess(api);
  const principalRole: 'admin' | 'user' | undefined = access.ready
    ? access.isAdmin
      ? 'admin'
      : 'user'
    : undefined;
  const isAdmin = principalRole !== 'user';
  const confirmedAdmin = access.ready && access.isAdmin;
  const sendMode = useSendMode();
  const editorMarkdown = useEditorMarkdown();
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
  const {
    principalStateStore,
    readingCoordinator,
    dismissals,
    attentionError,
    dismissAttention,
    restoreAttention,
  } = useWorkspaceStateSync({ api, eventStream, demo: Boolean(demo), disconnected, unauthorized });
  const workspacePermission = useWorkspacePermissionDefault(api, !demo && confirmedAdmin, {
    eventStream,
    workspaceKey: api.baseUrl,
    principalKey:
      principalStateStore.getSnapshot().principalId ?? (confirmedAdmin ? 'admin' : 'user'),
  });
  const refreshCatalog = useMutation({
    mutationFn: () => api.refreshCatalog(),
    onSuccess: () => cache.invalidateQueries({ queryKey: lifecycle.keys.catalog }),
  });
  const catalogData = visiblePierData(catalog.data, catalog.error);
  const sessions = catalogData?.sessions ?? [];
  const sessionGroups = useSessionGroups(api, eventStream, !demo && !unauthorized);
  useCatalogRevisionDeviceRefresh(
    cache,
    catalogData?.catalog?.revision,
    catalogData?.sessions,
    eventStream,
  );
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
  const nav = useWorkspaceManagerNavigation(selectView);
  const { navigateView, openPluginSettings } = nav;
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
  const hostSessionRegistry = useHostSessionPortalRegistry();
  const isPluginView =
    view !== 'console' && view !== 'quick-config' && view !== 'plugins' && view !== 'settings';
  const catalogLoaded = catalog.data !== undefined;
  useIdleThreadPrewarm(catalogLoaded);
  const inSessionThread =
    view === 'console' && Boolean(selected) && (!isMobileViewport || mobileLayer === 'detail');
  const previewOrOpenSession = (targetSessionId: string) => {
    if (!targetSessionId) return;
    if (isPluginView) return openSessionSideTab(targetSessionId);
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

  const sharedPaneProps = {
    api,
    sendMode: sendMode.mode,
    onChangeSendMode: sendMode.change,
    editorMarkdown: editorMarkdown.enabled,
    theme,
    lifecycle,
    toolBodyLoader,
    catalogData,
    providerLabels,
    dismissals,
    onDismissAttention: dismissAttention,
    disconnected: disconnected && !duringMaintenance(maintenance),
    onRefresh: refresh,
    demo,
    onShare: demo ? undefined : modals.setShareTarget,
    onCommands: palette.open,
    onManageProviders: () => modals.setShowProviders(true),
    onPreviewSession: openSessionSideTab,
    onSelectSession: openInConsole,
    onOpenFile: openArtifactTab,
    onSwitchRuntime: openSwitchRuntimeSeed,
  };
  const sharedThreadProps = {
    ...sharedPaneProps,
    catalogSessions: sessions,
    sessionGroupsBySession: sessionGroups.bySessionId,
    onNewChat: newChat,
    onActivatePane: () => setActivePane('main'),
    sidePanePluginMenu: {
      openEntries: sidePaneEntries,
      activeTabId: activeSideTabId,
      onOpenPluginTab: openPluginSideTab,
    },
  };
  const sidePaneElement = (
    <WorkspaceSidePane
      {...sharedPaneProps}
      open={sidePaneOpen}
      entries={sidePaneEntries}
      activeTabId={activeSideTabId}
      sessions={sessions}
      currentSession={selectedSession}
      locale={locale}
      isEn={isEn}
      onOpenInConsole={openInConsole}
      workspaceVisible={workspaceVisible || isPluginView}
      activePane={activePane}
      onSelectTab={selectSideTab}
      onCloseTab={closeSideTab}
      onBack={stepBackSidePane}
      onClose={closeSidePane}
      pushOverlayLayer={pushDrawerSheetOverlay}
      onUpdateArtifact={updateArtifactTab}
      onActivateSidePane={() => setActivePane('side-pane')}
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
            catalogRevision: catalogData?.catalog?.revision,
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
            openPluginSettings,
            openNewSession,
            mountHostSession: hostSessionRegistry.mount,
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
                managerTab={nav.managerTab}
                focusedPluginId={nav.focusedPluginId}
                onClearFocusedPluginId={nav.clearFocusedPluginId}
                isAdmin={isAdmin}
                isEn={isEn}
                demo={Boolean(demo)}
                theme={theme}
                onToggleTheme={onToggleTheme}
                sendMode={sendMode}
                editorMarkdown={editorMarkdown}
                workspacePermission={workspacePermission}
                onBackToConsole={nav.backToConsole}
                onOpenPlugins={() => navigateView('plugins')}
                onOpenPluginSettings={openPluginSettings}
                onOpenProviders={() => modals.setShowProviders(true)}
                onOpenView={nav.openHostView}
                onOpenWorkspaceView={navigateView}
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
                    sessionGroupsBySession={sessionGroups.bySessionId}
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
                    footerExtra={
                      demo && (
                        <DemoControls
                          demo={demo}
                          retry={retryConnection}
                          disconnected={disconnected}
                          selected={selected}
                          lifecycle={lifecycle}
                        />
                      )
                    }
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
                        ...sharedThreadProps,
                        deferRichEditor: !workspaceVisible,
                        selected: selected ?? '',
                        visible: workspaceVisible,
                        paneActive: workspaceVisible && mainShortcutsActive,
                        shortcutsActive: workspaceVisible && mainShortcutsActive,
                        initialHandoff: createdHandoff,
                        onClearHandoff: clearCreatedHandoff,
                        onOpenSidebar: backToList,
                      }}
                      newSessionProps={buildNewSessionHomeProps({
                        seedNonce: creationSeedKey,
                        client: api,
                        sessions,
                        editorMarkdown: editorMarkdown.enabled,
                        deferRichEditor: !workspaceVisible,
                        demo: !!demo,
                        initialPreset: creationPreset,
                        creationSeed,
                        onManageProviders: () => modals.setShowProviders(true),
                        onOpenSidebar: backToList,
                        onCreated: onSessionCreated,
                      })}
                    />
                    {view === 'console' ? sidePaneElement : null}
                  </div>
                </div>
              </Activity>

              <PluginWorkspaceViewOutlet
                viewKey={isPluginView ? view : undefined}
                activeView={view}
                locale={locale}
                theme={theme}
                onSelectSession={openInConsole}
                onPreviewSession={openSessionSideTab}
                onOpenSidePaneTab={openPluginSideTab}
                onNavigateView={navigateView}
                onOpenPluginSettings={openPluginSettings}
                sidePaneElement={sidePaneElement}
                hostSessionRegistry={hostSessionRegistry}
                sharedThreadProps={sharedThreadProps}
                paneActive={mainShortcutsActive}
              />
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
              onLoggedOut={demo ? undefined : onLoggedOut}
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
