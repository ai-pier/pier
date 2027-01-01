import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createElement, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  BuiltinWebPlugin,
  PierClient,
  PierWebPluginActions,
  PierWebPluginClient,
  PierWebPluginRuntime,
  SharedEventStream,
} from '@ai-pier/sdk';
import type {
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierWebPluginHost,
  PierWebSlot,
  PierWebState,
} from '@ai-pier/core/plugin';
import { PierPluginHost, usePierPluginHost } from '@ai-pier/react/shell';
import { appendComposerDraft } from './composer-draft.ts';

export type { BuiltinWebPlugin } from '@ai-pier/sdk';
export {
  PierPluginSlot as PluginSlot,
  PierPluginWorkspaceView as PluginWorkspaceViewMount,
} from '@ai-pier/react/shell';

type Actions = Pick<
  PierWebPluginHost,
  | 'selectSession'
  | 'openNewSession'
  | 'refreshCatalog'
  | 'openSidePaneTab'
  | 'openWorkspaceView'
  | 'openPluginSettings'
> &
  Required<Pick<PierWebPluginHost, 'previewSession'>> &
  Pick<PierWebPluginActions, 'configureWithCoordinator' | 'mountHostSession'>;

function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || '');
}
function matchesShortcut(event: KeyboardEvent, shortcut: string): boolean {
  const parts = shortcut
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return false;
  let needMod = false;
  let needCtrl = false;
  let needMeta = false;
  let needAlt = false;
  let needShift = false;
  let keyToken = '';
  for (const raw of parts) {
    const lower = raw.toLowerCase();
    if (lower === 'mod' || lower === 'cmdorctrl') needMod = true;
    else if (lower === 'ctrl' || lower === 'control') needCtrl = true;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') needMeta = true;
    else if (lower === 'alt' || lower === 'option') needAlt = true;
    else if (lower === 'shift') needShift = true;
    else keyToken = lower;
  }
  if (!keyToken) return false;
  const isMac = isMacPlatform();
  const expectMeta = needMeta || (needMod && isMac);
  const expectCtrl = needCtrl || (needMod && !isMac);
  if (
    event.metaKey !== expectMeta ||
    event.ctrlKey !== expectCtrl ||
    event.altKey !== needAlt ||
    event.shiftKey !== needShift
  ) {
    return false;
  }
  const eventKey = event.key.toLowerCase();
  if (eventKey === keyToken) return true;
  if (keyToken.length === 1 && event.code.toLowerCase() === `key${keyToken}`) return true;
  return false;
}
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

let activeWorkspacePluginHost: PierWebPluginRuntime | undefined;

/** Returns the active mounted workspace plugin runtime for top-level hooks outside `<PluginProvider>`. */
export function getActivePluginHost(): PierWebPluginRuntime | undefined {
  return activeWorkspacePluginHost;
}

function WorkspacePluginBindings({
  enableQueries,
  activeView,
  disconnected,
}: {
  enableQueries(active: boolean): void;
  activeView?: string;
  disconnected?: boolean;
}) {
  const host = usePierPluginHost();
  const cache = useQueryClient();
  const { version, pluginIds } = host.getSnapshot();
  const wasDisconnectedRef = useRef(Boolean(disconnected));
  useEffect(() => {
    const wasDisconnected = wasDisconnectedRef.current;
    wasDisconnectedRef.current = Boolean(disconnected);
    if (wasDisconnected && !disconnected && host.failures.length > 0) {
      void cache.invalidateQueries({ queryKey: ['plugins'] });
      void host.retryFailedPlugins();
    }
  }, [cache, disconnected, host]);
  useEffect(() => {
    activeWorkspacePluginHost = host;
    return () => {
      if (activeWorkspacePluginHost === host) activeWorkspacePluginHost = undefined;
    };
  }, [host]);
  useEffect(() => enableQueries(pluginIds.length > 0), [enableQueries, pluginIds.length]);
  useLayoutEffect(() => {
    host.setActiveView(activeView);
  }, [host, activeView]);
  const hasShortcutCommands = useMemo(
    () => [...host.commands].some((cmd) => Boolean(cmd.shortcut?.trim())),
    [version, host],
  );
  useEffect(() => {
    if (!hasShortcutCommands) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const editable = isEditableTarget(event.target);
      for (const cmd of host.getRegisteredCommands()) {
        if (!cmd.shortcut?.trim()) continue;
        if (editable && !event.altKey && !event.ctrlKey && !event.metaKey) continue;
        if (matchesShortcut(event, cmd.shortcut)) {
          event.preventDefault();
          void cmd.run();
          return;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasShortcutCommands, host]);

  return null;
}

export function PluginProvider({
  api,
  eventStream,
  builtinPlugins,
  activeView,
  state,
  actions,
  children,
}: {
  api: PierClient;
  eventStream?: Pick<SharedEventStream, 'subscribe'>;
  builtinPlugins?: readonly BuiltinWebPlugin[];
  activeView?: string;
  state: Pick<
    PierWebState,
    | 'sessions'
    | 'selectedSessionId'
    | 'catalogRevision'
    | 'manualRefreshEpoch'
    | 'newSessionEpoch'
    | 'dismissals'
    | 'disconnected'
    | 'principalRole'
    | 'workspaceId'
    | 'workspaceName'
    | 'consoleActive'
  >;
  actions: Actions;
  children: React.ReactNode;
}) {
  // Workspaces without a browser plugin don't need plugin inventory queries.
  const cache = useQueryClient();
  const [enabled, enableQueries] = useState(false);
  const pluginClient = useMemo<PierWebPluginClient>(() => {
    const sdkClient = api.withBaseUrl(api.baseUrl);
    return {
      baseUrl: api.baseUrl,
      plugins: (opts?: { signal?: AbortSignal }) =>
        cache.fetchQuery({
          queryKey: ['plugins'],
          queryFn: ({ signal }) => api.plugins({ signal: opts?.signal ?? signal }),
          retry: false,
          staleTime: 60_000,
        }),
      requestJson: api.requestJson.bind(api),
      readArtifact: api.readArtifact.bind(api),
      withBaseUrl: (nextBaseUrl: string) => api.withBaseUrl(nextBaseUrl),
      createSdkClient: () => sdkClient,
    };
  }, [api, cache]);
  const devices = useQuery({
    enabled,
    queryKey: ['devices'],
    queryFn: ({ signal }) => api.devices({ signal }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const runtimes = useQuery({
    enabled,
    queryKey: ['runtimes', ''],
    queryFn: ({ signal }) => api.runtimes({ signal }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const getState = useMemo(
    () => () => ({
      ...state,
      devices: devices.data?.devices ?? [],
      runtimes: runtimes.data ?? [],
      workspaceId: state.workspaceId ?? devices.data?.id,
      workspaceName: state.workspaceName ?? devices.data?.name,
    }),
    [
      state.sessions,
      state.selectedSessionId,
      state.catalogRevision,
      state.manualRefreshEpoch,
      state.newSessionEpoch,
      state.dismissals,
      state.disconnected,
      state.principalRole,
      state.workspaceId,
      state.workspaceName,
      state.consoleActive,
      devices.data,
      runtimes.data,
    ],
  );
  return createElement(
    PierPluginHost,
    {
      client: pluginClient,
      eventStream,
      builtinPlugins,
      initialView: activeView,
      actions: {
        ...actions,
        openPlugins: () => actions.openWorkspaceView('plugins'),
        openView: (target) => actions.openWorkspaceView(target === 'sessions' ? 'console' : target),
        openPluginSettings: (pluginId) =>
          actions.openPluginSettings
            ? actions.openPluginSettings(pluginId)
            : actions.openWorkspaceView('plugins'),
        getState,
        appendComposerContext: (payload) => appendComposerDraft(payload.sessionId!, payload),
      },
    },
    createElement(WorkspacePluginBindings, {
      enableQueries,
      activeView,
      disconnected: state.disconnected,
    }),
    children,
  );
}

export function usePlugins() {
  const host = usePierPluginHost();
  const { version } = host.getSnapshot();
  return useMemo(() => ({ ...host, version }), [host, version]);
}

export function useHasPluginSlot(name: PierWebSlot): boolean {
  const host = usePierPluginHost(true);
  const version = host?.getSnapshot().version;
  return useMemo(
    () => Boolean(host?.slots.some((slot) => slot.name === name)),
    [host, name, version],
  );
}

// Shared read-only pages can render a composer without installing workspace plugins.
export function useMentionPlugins() {
  const host = usePierPluginHost(true);
  const version = host?.getSnapshot().version;
  return useMemo(() => host && { ranks: host.ranks }, [host, version]);
}

export function useMessageActionPlugins() {
  const host = usePierPluginHost(true);
  const version = host?.getSnapshot().version;
  return useMemo(() => host && { messageActions: host.messageActions, version }, [host, version]);
}

export type CoordinatorAssistHandler = (
  request: PierCoordinatorAssistRequest,
) => void | PierCoordinatorAssistResult | Promise<void | PierCoordinatorAssistResult>;

/**
 * Optional workspace bridge to the unified coordinator assist pipeline
 * (includes all plugin-registered priority coordinator resolvers).
 */
export function useCoordinatorAssistBridge(): CoordinatorAssistHandler | undefined {
  const host = usePierPluginHost(true);
  return useMemo(
    () =>
      host?.configureWithCoordinator
        ? (request: PierCoordinatorAssistRequest) => host.configureWithCoordinator!(request)
        : undefined,
    [host],
  );
}
