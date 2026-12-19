import type { ReactNode } from 'react';
import { PluginWorkspaceViewMount, usePlugins } from '../plugin-host.ts';
import type { ThemeMode } from '../orchestration.ts';

/** Mounts the active plugin workspace view next to the shared side pane. */
export function PluginWorkspaceViewOutlet({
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
