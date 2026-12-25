import { useEffect, useMemo, type ReactNode } from 'react';
import type { PierEvent } from '@ai-pier/core';
import type { PierWorkspaceViewSelectSessionOptions } from '@ai-pier/core/plugin';
import { PluginWorkspaceViewMount, usePlugins } from '../plugin-host.ts';
import type { ThemeMode } from '../orchestration.ts';
import { createScopedOverlayStack } from './overlay-layer-stack.ts';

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
  onSelectSession(id: string, options?: PierWorkspaceViewSelectSessionOptions): void;
  onOpenSidePaneTab(tabId: string): void;
  onNavigateView(next: string): void;
  sidePaneElement: ReactNode;
}) {
  const plugins = usePlugins();
  const entry = plugins.getWorkspaceView(viewKey);
  const overlayStack = useMemo(() => createScopedOverlayStack(), [entry?.key]);
  const eventCleanups = useMemo(() => new Set<() => void>(), [entry?.key]);

  useEffect(() => {
    return () => {
      overlayStack.disposeAll();
      for (const off of [...eventCleanups]) {
        off();
      }
      eventCleanups.clear();
    };
  }, [overlayStack, eventCleanups]);

  if (!entry) return null;

  const createSdkClient = () => {
    const sdkClient = plugins.createSdkClient();
    if (!sdkClient) {
      throw new Error('Host SDK client is unavailable in the current session state');
    }
    return sdkClient;
  };

  const onEvent = (listener: (event: PierEvent) => void) => {
    const off = plugins.onEvent(listener);
    const wrapped = () => {
      eventCleanups.delete(wrapped);
      off();
    };
    eventCleanups.add(wrapped);
    return wrapped;
  };

  const onPluginEvent = (pluginIdOrType: string, listener: (event: PierEvent) => void) => {
    const off = plugins.onPluginEvent(pluginIdOrType, listener);
    const wrapped = () => {
      eventCleanups.delete(wrapped);
      off();
    };
    eventCleanups.add(wrapped);
    return wrapped;
  };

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
          createSdkClient,
          pushOverlayLayer: overlayStack.push,
          onEvent,
          onPluginEvent,
        }}
      />
      {sidePaneElement}
    </div>
  );
}
