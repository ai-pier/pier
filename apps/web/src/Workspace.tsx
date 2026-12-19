import { PluginSlot, PluginWorkspaceViewMount, usePlugins, PluginProvider } from './plugin-host.ts';
import { Activity, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ComponentProps } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type PierClient, PierClientError } from '@ai-pier/sdk';
import { UserBubbleMarkdown } from '@ai-pier/react';
import { duringMaintenance, type Session, type ToolBodyRef } from '@ai-pier/core';
import { createPierLifecycle, visiblePierData } from '@ai-pier/sdk/lifecycle';
import { usePierEvents } from './usePierEvents.ts';
import { pierCacheScope } from './pier-cache.ts';
import { AccessGate } from './AccessGate.tsx';
import { SettingsPage } from './SettingsPage.tsx';
import { PluginManager, type ManagerTab } from './PluginManager.tsx';
import { CommandBar } from './CommandBar.tsx';
import { NewSession } from './NewSession.tsx';
import { Sidebar } from './Sidebar.tsx';
import { Devices } from './Devices.tsx';
import { ProvidersDialog } from './ProvidersDialog.tsx';
import { ProtocolDrawer } from './ProtocolDrawer.tsx';
import { ShareDialog } from './ShareDialog.tsx';
import { ShowcaseGuide } from './ShowcaseGuide.tsx';
import type { ShowcaseStepSpec } from './docs-site/showcase/showcase-scenarios.ts';
import { PluginSidePaneTriggers, SidePaneHost } from './SidePaneHost.tsx';
import { useLocale } from './i18n.tsx';
import {
  isAttentionSession,
  useEditorMarkdown,
  useSendMode,
  type ThemeMode,
} from './orchestration.ts';
import {
  navigate,
  problem,
  isStaleNetworkFailure,
  readToken,
  forgetPasswordSession,
} from './environment.ts';
import { ConnectionBanner, type ConnectionBannerKind } from './ConnectionBanner.tsx';
import { SessionThreadPane, type DemoSource } from './SessionThreadPane.tsx';
import { useAttentionDismissals } from './useAttentionDismissals.ts';
import { useSidePaneTabs } from './useSidePaneTabs.ts';
import { useWorkspaceNavigation } from './useWorkspaceNavigation.ts';
import { useWorkspacePermissionDefault } from './useWorkspacePermissionDefault.ts';

function PluginWorkspaceViewOutlet({
  viewKey,
  locale,
  theme,
  onSelectSession,
  onOpenSidePaneTab,
  onNavigateView,
  sidePaneElement,
}: {
  viewKey: string;
  locale: 'zh' | 'en';
  theme: ThemeMode;
  onSelectSession(id: string): void;
  onOpenSidePaneTab(tabId: string): void;
  onNavigateView(next: string): void;
  sidePaneElement: ReactNode;
}) {
  const plugins = usePlugins();
  const entry = plugins.getWorkspaceView(viewKey);
  if (!entry) return null;
  return (
    <div className="shell-workspace">
      <PluginWorkspaceViewMount
        key={entry.key}
        entry={entry}
        context={{
          client: plugins.getSidePaneClient(),
          locale,
          isEn: locale === 'en',
          theme,
          isActive: true,
          selectSession: onSelectSession,
          openSidePaneTab: onOpenSidePaneTab,
          navigateView: onNavigateView,
        }}
      />
      {sidePaneElement}
    </div>
  );
}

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
  const toggleTheme = onToggleTheme;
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
  const { status, disconnected, retry: retryConnection, maintenance } = usePierEvents(lifecycle);
  const catalog = useQuery(lifecycle.catalogOptions());
  const refreshCatalog = useMutation({
    mutationFn: () => api.refreshCatalog(),
    onSuccess: () => cache.invalidateQueries({ queryKey: lifecycle.keys.catalog }),
  });
  const catalogData = visiblePierData(catalog.data, catalog.error);
  const sessions = catalogData?.sessions ?? [];

  const catalogRevision = catalogData?.catalog?.revision;
  const prevCatalogRevisionRef = useRef(catalogRevision);
  useEffect(() => {
    if (catalogRevision === undefined || prevCatalogRevisionRef.current === catalogRevision) return;
    prevCatalogRevisionRef.current = catalogRevision;
    void cache.invalidateQueries({ queryKey: ['new-session-devices'] });
    void cache.invalidateQueries({ queryKey: ['devices'] });
  }, [cache, catalogRevision]);

  const [showDevices, setShowDevices] = useState(false);
  const [showProviders, setShowProviders] = useState(false);
  const [showProtocol, setShowProtocol] = useState(false);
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
  const [forcedTriage, setForcedTriage] = useState<'attention' | 'running' | undefined>();
  const [managerTab, setManagerTab] = useState<ManagerTab>('plugins');
  const [demoResult, setDemoResult] = useState('');

  const {
    view,
    selectView,
    mobileSidebarOpen,
    setMobileSidebarOpen,
    isMobileViewport,
    selected,
    selectedSession,
    creationSeed,
    creationSeedKey,
    creationPreset,
    createdHandoff,
    clearCreatedHandoff,
    openNewSessionHome,
    sessionCreationContext,
    openInConsole,
    onSessionCreated,
  } = useWorkspaceNavigation({ demo, sessions, lifecycle, closeSidePane, closeSideTab });
  const navigateView = (next: string, tab: ManagerTab = 'plugins') => {
    if (next === 'plugins') setManagerTab(tab);
    selectView(next);
  };
  const handleSwitchRuntimeSeed = (
    seed: Parameters<NonNullable<ComponentProps<typeof SessionThreadPane>['onSwitchRuntime']>>[0],
  ) =>
    openNewSessionHome({
      sourceSessionId: seed.sourceSessionId,
      lineageKind: 'switch-runtime',
      deviceId: seed.deviceId,
      agent: seed.agent,
      cwd: seed.cwd,
      text: seed.text,
      preferredPermissionMode: seed.permissionMode,
    });
  useEffect(() => {
    if (catalog.error instanceof PierClientError && catalog.error.status === 401) {
      const token = readToken();
      if (token) forgetPasswordSession(token);
    }
  }, [catalog.error]);

  if (catalog.error instanceof PierClientError && catalog.error.status === 401)
    return <AccessGate message="当前标签页的授权已失效。" onGranted={onGranted} />;

  const refresh = () => {
    if (!refreshCatalog.isPending) refreshCatalog.mutate();
    if (selected) {
      void cache.invalidateQueries({ queryKey: lifecycle.keys.session(selected) });
    }
  };

  const handleConnectionRetry = () => {
    retryConnection();
    refresh();
  };

  const bannerKind: ConnectionBannerKind | undefined =
    maintenance && (duringMaintenance(maintenance) || status === 'online')
      ? 'maintenance'
      : status === 'online'
        ? undefined
        : status;

  const catalogFailure = catalog.error ?? refreshCatalog.error;
  const hasCatalogData = Boolean(catalogData);
  // Connectivity outages while cached sessions are on screen are owned by the
  // global connection banner. Other background failures (e.g. a 503 from one
  // slow runtime) must stay visible but must not replace a usable catalog with a
  // blocking red alert; only a first load with no snapshot is a hard failure.
  const staleNetworkFailure = isStaleNetworkFailure(
    disconnected,
    sessions.length > 0,
    catalogFailure,
  );
  const sidebarFailure =
    catalogFailure && !hasCatalogData && !staleNetworkFailure
      ? problem(catalogFailure, isEn ? 'en' : 'zh')
      : '';
  const sidebarNotice = catalogFailure
    ? hasCatalogData && !staleNetworkFailure
      ? problem(catalogFailure, isEn ? 'en' : 'zh')
      : ''
    : catalogData?.catalog?.refreshState === 'stale'
      ? isEn
        ? 'Catalog refresh is taking longer than expected; showing the last published sessions.'
        : '目录刷新超时，当前显示上次采集的会话，稍后将自动更新。'
      : '';

  function handleSelectShowcaseStep(step: ShowcaseStepSpec) {
    if (step.targetView === 'console') {
      if (step.targetSessionId) navigate(step.targetSessionId);
      selectView('console');
    } else {
      selectView(step.targetView);
    }
  }

  function jumpToAttention() {
    const hasAttention = sessions.some((s) => isAttentionSession(s, dismissals));
    setForcedTriage(hasAttention ? 'attention' : 'running');
    selectView('console');
  }

  const demoControls = demo && (
    <details className="demo-controls">
      <summary>{isEn ? 'Demo Data · Stream & Cache' : '演示数据 · 连接与缓存'}</summary>
      <div className="demo-controls-buttons">
        <button
          type="button"
          className="text-button"
          onClick={disconnected ? () => demo.reconnect() : demo.disconnect}
        >
          {disconnected
            ? isEn
              ? 'Reconnect & Resync'
              : '重连并补读'
            : isEn
              ? 'Disconnect SSE'
              : '断开事件'}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={!selected}
          onClick={async () => {
            const options = lifecycle.conversationOptions(selected, 2);
            const previous = cache.getQueryData(options.queryKey);
            const result = await cache.fetchQuery({ ...options, staleTime: 0 });
            setDemoResult(
              previous === result
                ? isEn
                  ? 'Revision unchanged — ETag cache reused.'
                  : '版本未变，已复用缓存。'
                : isEn
                  ? `Fetched last ${result.conversation.exchanges.length} turns.`
                  : `取到最近 ${result.conversation.exchanges.length} 轮。`,
            );
          }}
        >
          {isEn ? 'Read Last 2 Turns' : '读最近 2 轮'}
        </button>
      </div>
      {demoResult && <p role="status">{demoResult}</p>}
    </details>
  );

  const workspaceVisible = view === 'console' && !(isMobileViewport && mobileSidebarOpen);

  const sidePaneElement = (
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
          onManageProviders={() => setShowProviders(true)}
          onPreviewSession={openSessionSideTab}
          onOpenFile={openArtifactTab}
          paneActive={workspaceVisible && isActive && activePane === 'side-pane'}
          shortcutsActive={workspaceVisible && activePane === 'side-pane' && isActive}
          onActivatePane={() => setActivePane('side-pane')}
          ariaLabel={isEn ? 'Side Peer Session' : '旁路对照会话'}
          onSwitchRuntime={handleSwitchRuntimeSeed}
        />
      )}
    />
  );

  return (
    <UserBubbleMarkdown.Provider value={editorMarkdown.enabled}>
      <PluginProvider
        api={api}
        builtinPlugins={demo?.builtinPlugins}
        state={{
          sessions,
          selectedSessionId: selected,
          catalogRevision: catalogData?.catalog?.revision,
          dismissals,
          disconnected,
        }}
        actions={{
          selectSession: openInConsole,
          refreshCatalog: refresh,
          openSidePaneTab: openPluginSideTab,
          openWorkspaceView: selectView,
          openNewSession(opts) {
            const sourceContext = sessionCreationContext(opts?.sourceSessionId);
            const preserveForm = !opts?.sourceSessionId && !selected;
            openNewSessionHome({
              ...(sourceContext ?? {}),
              pluginData: opts?.pluginData,
              text: opts?.titleHint,
              enableMcp: opts?.enableMcp,
              ...(opts?.sourceSessionId && { sourceSessionId: opts.sourceSessionId }),
              preserveForm,
            });
          },
        }}
      >
        <div className="app-frame">
          {view !== 'settings' && (
            <CommandBar
              view={view}
              onChangeView={navigateView}
              sessions={sessions}
              dismissals={dismissals}
              demo={!!demo}
              theme={theme}
              onToggleTheme={toggleTheme}
              onOpenDevices={() => setShowDevices(true)}
              onOpenProviders={() => setShowProviders(true)}
              onJumpAttention={jumpToAttention}
            />
          )}

          <div className="app-main">
            {bannerKind && (
              <ConnectionBanner
                kind={bannerKind}
                maintenance={maintenance}
                onRetry={bannerKind === 'maintenance' ? undefined : handleConnectionRetry}
              />
            )}
            {demo && view !== 'settings' && (
              <ShowcaseGuide
                view={view}
                selectedSessionId={selected}
                onSelectStep={handleSelectShowcaseStep}
                onOpenProtocol={() => setShowProtocol(true)}
              />
            )}

            {view === 'plugins' && (
              <main className="workspace-page" aria-label={isEn ? 'Plugins' : '插件管理'}>
                <div className="page-content">
                  <h1>{isEn ? 'Plugins' : '插件管理'}</h1>
                  <PluginManager api={api} initialTab={managerTab} />
                </div>
              </main>
            )}
            {view === 'settings' && (
              <SettingsPage
                sendMode={sendMode}
                editorMarkdown={editorMarkdown}
                theme={theme}
                onToggleTheme={toggleTheme}
                onBack={() =>
                  history.state?.fromWorkspace ? history.back() : selectView('console')
                }
                onOpenPlugins={() => navigateView('plugins')}
                workspacePermission={workspacePermission}
              />
            )}

            <Activity mode={view === 'console' ? 'visible' : 'hidden'}>
              <div
                className={
                  'shell' +
                  (selected ? ' has-selection' : '') +
                  (mobileSidebarOpen ? ' is-mobile-sidebar-open' : '') +
                  (sidePaneOpen ? ' has-side-pane' : '')
                }
              >
                <Sidebar
                  client={api}
                  sessions={sessions}
                  selectedSessionId={selected}
                  onSelectSession={(id) => {
                    setMobileSidebarOpen(false);
                    navigate(id);
                  }}
                  issues={catalogData?.issues ?? []}
                  loading={catalog.isPending}
                  failure={sidebarFailure}
                  notice={sidebarNotice}
                  onRefresh={refresh}
                  refreshing={refreshCatalog.isPending}
                  onNewSession={() => openNewSessionHome(sessionCreationContext())}
                  providerLabels={providerLabels}
                  dismissals={dismissals}
                  attentionError={attentionError}
                  onDismissAttention={dismissAttention}
                  onRestoreAttention={restoreAttention}
                  allowRename={!demo}
                  allowArchive={!demo}
                  heading={demo ? (isEn ? 'Sessions' : '样板间会话') : undefined}
                  footerExtra={demoControls}
                  forcedTriage={forcedTriage}
                  onClearForcedTriage={() => setForcedTriage(undefined)}
                  onCloseMobile={() => setMobileSidebarOpen(false)}
                  onOpenSourceGuidance={() => navigateView('plugins', 'runtimes')}
                />
                <div className="shell-workspace">
                  {selected ? (
                    <SessionThreadPane
                      api={api}
                      sendMode={sendMode.mode}
                      editorMarkdown={editorMarkdown.enabled}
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
                      onManageProviders={() => setShowProviders(true)}
                      onPreviewSession={openSessionSideTab}
                      onOpenFile={openArtifactTab}
                      paneActive={workspaceVisible && mainShortcutsActive}
                      shortcutsActive={workspaceVisible && mainShortcutsActive}
                      onActivatePane={() => setActivePane('main')}
                      initialHandoff={createdHandoff}
                      onClearHandoff={clearCreatedHandoff}
                      onOpenSidebar={() => setMobileSidebarOpen(true)}
                      sidePaneTriggers={
                        <PluginSidePaneTriggers
                          session={selectedSession}
                          locale={locale}
                          theme={theme}
                          openEntries={sidePaneEntries}
                          activeTabId={activeSideTabId}
                          onOpenPluginTab={openPluginSideTab}
                        />
                      }
                      onSwitchRuntime={handleSwitchRuntimeSeed}
                    />
                  ) : (
                    <NewSession
                      mode="home"
                      seedNonce={creationSeedKey}
                      client={api}
                      sessions={sessions}
                      editorMarkdown={editorMarkdown.enabled}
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
                      onOpenSidebar={() => setMobileSidebarOpen(true)}
                      onCreated={onSessionCreated}
                    />
                  )}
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

          {shareTarget && (
            <ShareDialog client={api} session={shareTarget} close={() => setShareTarget(null)} />
          )}

          {showProtocol && <ProtocolDrawer onClose={() => setShowProtocol(false)} />}

          {showDevices && (
            <Devices
              client={api}
              close={() => {
                setShowDevices(false);
                void cache.invalidateQueries({ queryKey: ['new-session-devices'] });
                void cache.invalidateQueries({ queryKey: ['devices'] });
              }}
            />
          )}

          {showProviders && <ProvidersDialog client={api} close={() => setShowProviders(false)} />}

          <PluginSlot name="overlay" context={{}} />
        </div>
      </PluginProvider>
    </UserBubbleMarkdown.Provider>
  );
}
