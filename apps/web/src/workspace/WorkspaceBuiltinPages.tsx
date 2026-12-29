import { Suspense } from 'react';
import type { PierClient } from '@ai-pier/sdk';
import { AppErrorBoundary } from '../AppErrorBoundary.tsx';
import type { ManagerTab } from '../PluginManager.tsx';
import type { ThemeMode } from '../orchestration.ts';
import type { useEditorMarkdown, useSendMode } from '../orchestration.ts';
import type { useWorkspacePermissionDefault } from '../useWorkspacePermissionDefault.ts';
import { PluginManager, SettingsPage } from './lazy-views.ts';

export function WorkspaceBuiltinPages({
  view,
  api,
  managerTab,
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
}: {
  view: string;
  api: PierClient;
  managerTab: ManagerTab;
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
}) {
  return (
    <>
      {view === 'plugins' && (
        <main className="workspace-page" aria-label={isEn ? 'Plugins' : '插件管理'}>
          <div className="page-content">
            <h1>{isEn ? 'Plugins' : '插件管理'}</h1>
            <AppErrorBoundary variant="view" section="plugins" resetKey={`${view}:${managerTab}`}>
              <Suspense fallback={null}>
                <PluginManager api={api} initialTab={managerTab} isAdmin={isAdmin} />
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
