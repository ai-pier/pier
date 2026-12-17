import { useLayoutEffect, useMemo, useRef } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierSidePaneContext, PierWebCommand } from '@ai-pier/core/plugin';
import type { PierWebPluginRuntime, RegisteredSidePaneTab } from '@ai-pier/sdk';
import {
  PierPluginSlot,
  usePluginMount,
  usePluginRuntime,
  usePluginTheme,
} from './PierPluginHost.tsx';
import {
  SidePaneFrame,
  type SidePaneFrameProps,
  type PierSidePaneTabItem,
} from './PierSidePane.tsx';

export interface PierSidePaneProps extends Partial<SidePaneFrameProps> {
  host?: PierWebPluginRuntime;
  pluginTabs?: readonly RegisteredSidePaneTab[];
  openTabIds?: readonly string[];
  session?: Session;
  sessionId?: string;
  deviceId?: string;
  cwd?: string;
}

// Visibility controls launchers only. The pane and its counter share the host's
// registered, open tabs, including those launched from a header slot.
export function resolveOpenPluginTabs(
  host: PierWebPluginRuntime,
  {
    openTabIds,
    activeTabId,
    pluginTabs,
  }: Pick<PierSidePaneProps, 'openTabIds' | 'activeTabId' | 'pluginTabs'>,
) {
  const state = host.getSnapshot();
  const keys =
    openTabIds ?? (activeTabId && !state.openTabIds.length ? [activeTabId] : state.openTabIds);
  const opened = new Map<string, RegisteredSidePaneTab>();
  for (const key of keys) {
    const entry = pluginTabs
      ? pluginTabs.find((item) => item.key === key)
      : host.getSidePaneTab(key);
    if (entry) opened.set(entry.key, entry);
  }
  return opened;
}

export function PierPluginSidePaneTab({
  host: override,
  entry,
  context,
}: {
  host?: PierWebPluginRuntime;
  entry: RegisteredSidePaneTab;
  context: Omit<PierSidePaneContext, 'registerCommand'>;
}) {
  const host = usePluginRuntime(override);
  const commands = useRef(new Set<() => void>());
  const registerCommand = useMemo(
    () => (command: PierWebCommand) => {
      if (!host) throw new Error('Missing PierPluginHost');
      const off = host.registerPluginCommand(entry.pluginId, command);
      const release = () => {
        commands.current.delete(release);
        off();
      };
      commands.current.add(release);
      return release;
    },
    [host, entry],
  );
  const ctx = { ...context, registerCommand };
  const ref = usePluginMount(entry.tab.mount, ctx);
  useLayoutEffect(
    () => () => {
      commands.current.forEach((release) => release());
    },
    [entry],
  );
  return (
    <>
      <div
        ref={ref}
        className="pier-plugin-sidepane-host"
        data-plugin={entry.pluginId}
        data-sidepane-tab={entry.tab.id}
      />
      <PierPluginSlot
        host={host}
        name="workbench.sidePane"
        pluginId={entry.pluginId}
        context={ctx}
      />
    </>
  );
}

export function PierSidePane({
  host: override,
  pluginTabs,
  openTabIds,
  session,
  sessionId,
  deviceId,
  cwd,
  ...props
}: PierSidePaneProps) {
  const host = usePluginRuntime(override);
  const inheritedTheme = usePluginTheme();
  if (!host || (props.tabs && !pluginTabs && !openTabIds)) {
    if (!props.tabs || !props.onClose) throw new Error('Provide a plugin host or tabs and onClose');
    return (
      <SidePaneFrame
        {...props}
        theme={props.theme ?? inheritedTheme}
        tabs={props.tabs}
        open={props.open ?? true}
        onClose={props.onClose}
      />
    );
  }
  const state = host.getSnapshot();
  const menu = state.sidePaneContext;
  const target = sessionId ?? session?.id ?? menu?.sessionId ?? host.getState().selectedSessionId;
  const current =
    session?.id === target ? session : host.getState().sessions.find((item) => item.id === target);
  const activeMenu = menu?.sessionId === target ? menu : undefined;
  const locale = props.locale ?? menu?.locale ?? 'zh';
  const theme = props.theme ?? menu?.theme ?? inheritedTheme ?? 'light';
  const onCloseTab = props.onCloseTab ?? host.closeSidePaneTab;
  const opened = resolveOpenPluginTabs(host, {
    openTabIds,
    activeTabId: props.activeTabId,
    pluginTabs,
  });
  const tabs: PierSidePaneTabItem[] = [...(props.tabs ?? [])];
  for (const entry of opened.values()) {
    tabs.push({
      id: entry.key,
      title: entry.tab.title,
      icon: entry.tab.icon ?? 'puzzle',
      keepMounted: entry.tab.keepMounted,
      content: ({ isActive }) => (
        <PierPluginSidePaneTab
          host={host}
          entry={entry}
          context={{
            sessionId: target,
            cwd: cwd ?? activeMenu?.cwd ?? current?.cwd,
            deviceId: deviceId ?? activeMenu?.deviceId ?? current?.device?.id,
            locale,
            theme,
            isActive,
            client: host.getSidePaneClient(),
            close: () => onCloseTab(entry.key),
            appendComposerContext: (payload) => host.appendComposerContext(payload, target),
          }}
        />
      ),
    });
  }
  return (
    <SidePaneFrame
      {...props}
      locale={locale}
      theme={theme}
      tabs={tabs}
      open={props.open ?? tabs.length > 0}
      activeTabId={props.activeTabId ?? state.activeTabId}
      onSelectTab={props.onSelectTab ?? host.openSidePaneTab}
      onCloseTab={onCloseTab}
      onClose={props.onClose ?? host.closeSidePane}
    />
  );
}
