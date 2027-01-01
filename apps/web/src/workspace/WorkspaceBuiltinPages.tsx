import { Suspense } from 'react';
import type { PierHostViewTarget } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { AppErrorBoundary } from '../AppErrorBoundary.tsx';
import type { ManagerTab } from '../PluginManager.tsx';
import type { ThemeMode } from '../orchestration.ts';
import type { useEditorMarkdown, useSendMode } from '../orchestration.ts';
import type { useWorkspacePermissionDefault } from '../useWorkspacePermissionDefault.ts';
import { PluginManager, QuickConfigPage, SettingsPage } from './lazy-views.ts';

export function WorkspaceBuiltinPages({
  view,
  api,
  managerTab,
  focusedPluginId,
  onClearFocusedPluginId,
  isAdmin,
  isEn,
  demo,
  theme,
  onToggleTheme,
  sendMode,
  editorMarkdown,
  workspacePermission,
  onBackToConsole,
  onOpenPlugins,
  onOpenPluginSettings,
  onOpenProviders,
  onOpenView,
  onOpenWorkspaceView,
}: {
  view: string;
  api: PierClient;
  managerTab: ManagerTab;
  focusedPluginId?: string;
  onClearFocusedPluginId(): void;
  isAdmin: boolean;
  isEn: boolean;
  demo: boolean;
  theme: ThemeMode;
  onToggleTheme(): void;
  sendMode: ReturnType<typeof useSendMode>;
  editorMarkdown: ReturnType<typeof useEditorMarkdown>;
  workspacePermission: ReturnType<typeof useWorkspacePermissionDefault>;
  onBackToConsole(): void;
  onOpenPlugins(): void;
  onOpenPluginSettings(pluginId: string): void;
  onOpenProviders(): void;
  onOpenView(target: PierHostViewTarget): void;
  onOpenWorkspaceView(viewId: string): void;
}) {
  return (
    <>
      {view === 'quick-config' && (
        <AppErrorBoundary variant="view" section="quick-config" resetKey={view}>
          <Suspense fallback={null}>
            <QuickConfigPage
              api={api}
              isAdmin={isAdmin}
              theme={theme}
              isActive={view === 'quick-config'}
              onOpenProviders={onOpenProviders}
              onOpenView={onOpenView}
              onOpenWorkspaceView={onOpenWorkspaceView}
              onOpenPluginSettings={onOpenPluginSettings}
            />
          </Suspense>
        </AppErrorBoundary>
      )}
      {view === 'plugins' && (
        <main className="workspace-page" aria-label={isEn ? 'Plugins' : '插件管理'}>
          <div className="page-content">
            <h1>{isEn ? 'Plugins' : '插件管理'}</h1>
            <AppErrorBoundary
              variant="view"
              section="plugins"
              resetKey={`${view}:${managerTab}:${focusedPluginId ?? ''}`}
            >
              <Suspense fallback={null}>
                <PluginManager
                  api={api}
                  initialTab={managerTab}
                  initialPluginId={focusedPluginId}
                  onClearInitialPluginId={onClearFocusedPluginId}
                  isAdmin={isAdmin}
                />
              </Suspense>
            </AppErrorBoundary>
          </div>
        </main>
      )}
      {view === 'settings' && (
        <AppErrorBoundary variant="view" section="settings" resetKey={view}>
          <Suspense fallback={null}>
            <SettingsPage
              client={api}
              sendMode={sendMode}
              editorMarkdown={editorMarkdown}
              theme={theme}
              onToggleTheme={onToggleTheme}
              onBack={onBackToConsole}
              onOpenPlugins={onOpenPlugins}
              onOpenPluginSettings={onOpenPluginSettings}
              workspacePermission={workspacePermission}
              isAdmin={isAdmin}
              showAutoUpdate={!demo}
            />
          </Suspense>
        </AppErrorBoundary>
      )}
    </>
  );
}
