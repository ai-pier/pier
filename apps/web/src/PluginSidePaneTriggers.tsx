import type { Session } from '@ai-pier/core';
import { PierToolsMenu } from '@ai-pier/react';
import type { UiLocale } from './i18n.tsx';
import type { SidePaneEntry } from './SidePaneHost.tsx';

export interface SidePanePluginMenuProps {
  openEntries?: readonly SidePaneEntry[];
  activeTabId?: string;
  onOpenPluginTab(tabKey: string): void;
}

export function PluginSidePaneTriggers({
  session,
  locale,
  theme,
  openEntries,
  activeTabId,
  onOpenPluginTab,
}: SidePanePluginMenuProps & {
  session?: Session;
  locale: UiLocale;
  theme: 'light' | 'dark';
}) {
  return (
    <PierToolsMenu
      session={session}
      locale={locale}
      theme={theme}
      presentation="auto"
      activeTabId={activeTabId?.replace(/^plugin:/, '')}
      openTabIds={openEntries?.flatMap((entry) =>
        entry.kind === 'plugin' ? [entry.pluginTabKey] : [],
      )}
      onOpenTab={onOpenPluginTab}
    />
  );
}
