import type { Session } from '@ai-pier/core';
import type {
  PierComposerContextPayload,
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierRegisteredCommand,
  PierSidePaneClient,
  PierSidePaneVisibilityContext,
  PierWebPluginHost,
  PierWebSdkClient,
  PierWebState,
} from '@ai-pier/core/plugin';
import type { PierClient, SharedEventStream } from './index.ts';
import {
  detectSensitiveSecretInRequest,
  executeDefaultCoordinatorAssist,
} from './coordinator-assist.ts';
import {
  createPluginRegistry,
  type PierWebPluginFailure,
  type RegisteredSidePaneTab,
  type RegisteredWebSlot,
  type RegisteredWorkspaceView,
} from './web-plugin-registry.ts';

export interface PierWebPluginClient extends Pick<
  PierClient,
  'baseUrl' | 'plugins' | 'requestJson' | 'readArtifact'
> {
  withBaseUrl(baseUrl: string): PierWebPluginClient;
  /** Optional factory creating a full authenticated SDK client reusing the host transport. */
  createSdkClient?(): PierWebSdkClient;
}
export type PierWebPluginActions = Partial<
  Pick<
    PierWebPluginHost,
    | 'selectSession'
    | 'openNewSession'
    | 'refreshCatalog'
    | 'openSidePaneTab'
    | 'openWorkspaceView'
    | 'openPlugins'
    | 'openView'
    | 'getState'
    | 'subscribe'
  >
> & {
  appendComposerContext?(payload: PierComposerContextPayload): void | Promise<void>;
  configureWithCoordinator?(
    request: PierCoordinatorAssistRequest,
    context: {
      resolveCoordinatorCandidates(request: PierCoordinatorAssistRequest): readonly string[];
      filterCoordinatorCandidate(session: Session): boolean;
    },
  ): PierCoordinatorAssistResult | Promise<PierCoordinatorAssistResult>;
};
type Registration = (() => void) | void;
export interface BuiltinWebPlugin {
  id: string;
  register(host: PierWebPluginHost): Registration | Promise<Registration>;
}
export interface PierWebPluginHostOptions {
  baseUrl?: string;
  eventStream?: Pick<SharedEventStream, 'subscribe'>;
  allowPlugins?: readonly string[];
  denyPlugins?: readonly string[];
  builtinPlugins?: readonly BuiltinWebPlugin[];
  actions?: PierWebPluginActions;
  /** For framework render phases. Call start() on mount. */
  autoStart?: boolean;
}

export interface PierWebPluginSnapshot {
  version: number;
  /** Increments only on plugin load/failure/invalidation, not host state-only publishes. */
  pluginVersion?: number;
  pluginIds: readonly string[];
  failures: readonly PierWebPluginFailure[];
  slots: readonly RegisteredWebSlot[];
  sidePaneTabs: readonly RegisteredSidePaneTab[];
  workspaceViews: readonly RegisteredWorkspaceView[];
  commands: readonly PierRegisteredCommand[];
  openTabIds: readonly string[];
  activeTabId?: string;
  sidePaneContext?: PierSidePaneVisibilityContext;
}

export type PierWebPluginRuntime = ReturnType<typeof createPierWebPluginHost>;

type SidebarBinding = Pick<
  PierWebPluginActions,
  'selectSession' | 'openNewSession' | 'refreshCatalog'
> & {
  state: PierWebState;
};

export function createPierWebPluginHost(
  client: PierWebPluginClient,
  options: PierWebPluginHostOptions = {},
) {
  const api = options.baseUrl === undefined ? client : client.withBaseUrl(options.baseUrl);
  const paneClient: PierSidePaneClient = {
    request: api.requestJson.bind(api),
    readArtifact: api.readArtifact.bind(api),
  };
  const listeners = new Set<() => void>();
  const failures: PierWebPluginFailure[] = [];
  let actions = options.actions ?? {};
  let controller: AbortController | undefined;
  let ready = Promise.resolve();
  let unsubscribeState: Registration;
  let unsubscribeStream: Registration;
  let snapshot: PierWebPluginSnapshot | undefined;
  let version = 0;
  let pluginVersion = 0;
  let openTabIds: string[] = [];
  let activeTabId: string | undefined;
  let sidePaneContext: PierSidePaneVisibilityContext | undefined;
  let defaultState: PierWebState = { sessions: [], devices: [], runtimes: [] };
  let sidebar: { current: SidebarBinding } | undefined;
  function getState(): PierWebState {
    if (actions.getState) return actions.getState();
    if (!sidebar) return defaultState;
    const { state } = sidebar.current;
    return state.catalogRevision === undefined
      ? { ...state, catalogRevision: defaultState.catalogRevision }
      : state;
  }

  // Explicit workspace actions keep ownership. Embedded sidebars supply the same
  // contract for plugins without replacing unrelated host callbacks.
  function bindSidebar(initial: SidebarBinding) {
    if (sidebar) throw new Error('A plugin host can bind only one session sidebar');
    const owner = { current: initial };
    sidebar = owner;
    function notify() {
      if (controller && !actions.getState && registry.pluginIds().length) publish();
    }
    notify();
    return {
      update(next: SidebarBinding) {
        if (sidebar !== owner) return;
        const previous = owner.current.state;
        owner.current = next;
        if (previous !== next.state) notify();
      },
      dispose() {
        if (sidebar !== owner) return;
        sidebar = undefined;
        notify();
      },
    };
  }

  function bump(pluginChanged: boolean) {
    snapshot = undefined;
    version++;
    if (pluginChanged) pluginVersion++;
    if (controller) listeners.forEach((fn) => fn());
  }
  function invalidate() {
    bump(true);
  }
  function report(pluginId: string, phase: string) {
    failures.push({ pluginId, phase });
    console.error('Pier web plugin failed', pluginId, phase);
    invalidate();
  }
  function publish() {
    registry.publish();
    bump(false);
  }
  function setActions(next: PierWebPluginActions) {
    const previous = actions;
    actions = next;
    if (!controller) return;
    if (previous.subscribe !== next.subscribe) {
      unsubscribeState?.();
      unsubscribeState = actions.subscribe?.(publish);
    }
    if (previous.getState !== next.getState) publish();
  }

  function openSidePaneTab(key: string) {
    const entry = registry.methods.getSidePaneTab(key);
    if (entry) {
      if (!openTabIds.includes(entry.key)) openTabIds = [...openTabIds, entry.key];
      activeTabId = entry.key;
      invalidate();
    }
    actions.openSidePaneTab?.(entry?.key ?? key);
  }
  function closeSidePaneTab(key: string) {
    if (!openTabIds.includes(key)) return;
    openTabIds = openTabIds.filter((id) => id !== key);
    if (activeTabId === key) activeTabId = openTabIds.at(-1);
    invalidate();
  }
  async function appendComposerContext(payload: PierComposerContextPayload, sessionId?: string) {
    if (!controller || !actions.appendComposerContext)
      throw new Error('Composer bridge unavailable');
    const target =
      payload.sessionId?.trim() ||
      sessionId?.trim() ||
      getState().selectedSessionId?.trim() ||
      sidePaneContext?.sessionId?.trim();
    if (!target) throw new Error('A target session is required');
    await actions.appendComposerContext({ ...payload, sessionId: target });
  }
  async function configureWithCoordinator(
    request: PierCoordinatorAssistRequest,
  ): Promise<PierCoordinatorAssistResult> {
    if (!controller) throw new Error('Coordinator assist bridge unavailable');
    if (!request || typeof request !== 'object' || typeof request.intent !== 'string') {
      return { outcome: 'cancelled' };
    }
    const normalized: PierCoordinatorAssistRequest = {
      ...request,
      capability: typeof request.capability === 'string' ? request.capability.trim() : '',
      intent: request.intent.trim(),
      delivery: request.delivery === 'send-if-ready' ? 'send-if-ready' : 'draft',
    };
    if (!normalized.intent) return { outcome: 'cancelled' };
    // Hard-block secrets across ALL request fields BEFORE invoking any resolver, host handler, draft writer, or sender.
    if (detectSensitiveSecretInRequest(normalized).matched) {
      return { outcome: 'cancelled', reason: 'secret-blocked' };
    }
    if (actions.configureWithCoordinator) {
      return await actions.configureWithCoordinator(normalized, {
        resolveCoordinatorCandidates: registry.methods.resolveCoordinatorCandidates,
        filterCoordinatorCandidate: registry.methods.filterCoordinatorCandidate,
      });
    }
    const current = getState();
    const select = actions.selectSession ?? sidebar?.current.selectSession;
    const openNew = actions.openNewSession ?? sidebar?.current.openNewSession;
    return executeDefaultCoordinatorAssist(normalized, {
      sessions: current.sessions,
      selectedSessionId: current.selectedSessionId,
      resolverCandidates: registry.methods.resolveCoordinatorCandidates(normalized),
      candidateFilters: [registry.methods.filterCoordinatorCandidate],
      principalRole: current.principalRole,
      locale: sidePaneContext?.locale,
      targetLabel: current.workspaceName || current.workspaceId,
      selectSession: select ? (id) => select(id) : undefined,
      openNewSession: openNew ? (opts) => openNew(opts) : undefined,
      appendComposerContext: actions.appendComposerContext
        ? (payload) => appendComposerContext(payload, payload.sessionId)
        : undefined,
    });
  }
  const registry = createPluginRegistry(
    {
      request: paneClient.request,
      getState,
      invalidate,
      openSidePaneTab,
      appendComposerContext,
      configureWithCoordinator,
      selectSession: (id, opts) =>
        (actions.selectSession ?? sidebar?.current.selectSession)?.(id, opts),
      openNewSession: (opts) => (actions.openNewSession ?? sidebar?.current.openNewSession)?.(opts),
      refreshCatalog: () => (actions.refreshCatalog ?? sidebar?.current.refreshCatalog)?.(),
      openWorkspaceView: (id) => actions.openWorkspaceView?.(id),
      openPlugins: () =>
        actions.openPlugins ? actions.openPlugins() : actions.openWorkspaceView?.('plugins'),
      openView: (view) =>
        actions.openView
          ? actions.openView(view)
          : actions.openWorkspaceView?.(view === 'sessions' ? 'console' : view),
    },
    report,
    closeSidePaneTab,
  );

  function getSnapshot(): PierWebPluginSnapshot {
    return (snapshot ??= {
      version,
      pluginVersion,
      pluginIds: registry.pluginIds(),
      failures: [...failures],
      slots: [...registry.slots],
      sidePaneTabs: [...registry.sidePaneTabs],
      workspaceViews: registry.methods.listWorkspaceViews(),
      commands: [...registry.commands],
      activeTabId,
      openTabIds,
      sidePaneContext,
    });
  }

  async function discover(signal: AbortSignal) {
    const allowed = (id: string) =>
      (!options.allowPlugins || options.allowPlugins.includes(id)) &&
      !options.denyPlugins?.includes(id);
    async function load(
      id: string,
      source: BuiltinWebPlugin | { entryUrl: string; cssUrl?: string; version?: string },
    ) {
      if (signal.aborted || !allowed(id)) return;
      if (registry.pluginIds().includes(id)) {
        report(id, 'duplicate');
        return;
      }
      const { scope, host } = registry.create(id);
      let phase = 'import';
      try {
        let plugin: Pick<BuiltinWebPlugin, 'register'>;
        if ('register' in source) plugin = source;
        else {
          // Only load this plugin's own canonical asset routes from the authenticated discovery.
          const root = '/api/plugins/' + encodeURIComponent(id) + '/web/';
          if (
            !id ||
            id === '.' ||
            id === '..' ||
            source.entryUrl !== root + 'entry.js' ||
            (source.cssUrl !== undefined && source.cssUrl !== root + 'style.css')
          ) {
            throw new Error('Invalid web plugin asset path');
          }
          const versionQuery =
            source.version !== undefined ? '?v=' + encodeURIComponent(source.version) : '';
          if (source.cssUrl) {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = api.baseUrl + source.cssUrl + versionQuery;
            link.dataset.pierPlugin = id;
            link.onerror = () => scope.fail('style');
            scope.own(() => {
              link.onerror = null;
              link.remove();
            });
            document.head.append(link);
          }
          const entryUrl = api.baseUrl + source.entryUrl + versionQuery;
          plugin = await import(/* @vite-ignore */ entryUrl);
        }
        if (!scope.active()) return;
        phase = 'register';
        const dispose = await plugin.register(host);
        if (typeof dispose === 'function') scope.own(dispose);
        if (scope.active()) invalidate();
      } catch {
        scope.fail(phase);
      }
    }
    for (const plugin of options.builtinPlugins ?? []) await load(plugin.id, plugin);
    if (signal.aborted) return;
    const plugins = await api.plugins({ signal });
    for (const { id, web, version: pluginVersion } of plugins) {
      if (signal.aborted) return;
      if (web) await load(id, { ...web, version: pluginVersion });
    }
  }

  function start() {
    if (controller) return ready;
    controller = new AbortController();
    const { signal } = controller;
    failures.length = 0;
    snapshot = undefined;
    try {
      unsubscribeState = actions.subscribe?.(publish);
      unsubscribeStream = options.eventStream?.subscribe(
        (event) => {
          registry.emitEvent(event);
          publish();
        },
        {
          onPluginEvent(event) {
            registry.emitPluginEvent(event);
            publish();
          },
          onCatalog(revision) {
            defaultState = { ...defaultState, catalogRevision: revision };
            publish();
          },
        },
      );
    } catch (error) {
      dispose();
      throw error;
    }
    ready = discover(signal).catch(() => {
      if (!signal.aborted) report('discovery', 'discovery');
    });
    return ready;
  }
  function dispose() {
    const previous = controller;
    controller = undefined;
    previous?.abort();
    const subscriptions = [unsubscribeState, unsubscribeStream];
    unsubscribeState = unsubscribeStream = undefined;
    for (const off of subscriptions) {
      try {
        off?.();
      } catch {
        report('host', 'unsubscribe');
      }
    }
    registry.stop();
    sidebar = undefined;
    sidePaneContext = undefined;
    activeTabId = undefined;
    openTabIds = [];
    defaultState = { sessions: [], devices: [], runtimes: [] };
    snapshot = undefined;
    listeners.forEach((fn) => fn());
    listeners.clear();
  }
  if (options.autoStart !== false) void start();

  return {
    api,
    eventStream: options.eventStream,
    bindSidebar,
    start,
    dispose,
    getState,
    setActions,
    getSnapshot,
    get ready() {
      return ready;
    },
    get failures() {
      return getSnapshot().failures;
    },
    get slots() {
      return getSnapshot().slots;
    },
    get commands() {
      return getSnapshot().commands;
    },
    get sidePaneTabs() {
      return getSnapshot().sidePaneTabs;
    },
    get workspaceViews() {
      return getSnapshot().workspaceViews;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...registry.methods,
    invalidateSidePaneTabs: invalidate,
    getSidePaneClient: () => paneClient,
    createSdkClient: () => api.createSdkClient?.(),
    appendComposerContext,
    configureWithCoordinator,
    openSidePaneTab,
    closeSidePaneTab,
    closeSidePane() {
      openTabIds = [];
      activeTabId = undefined;
      invalidate();
    },
    setSidePaneContext(context: PierSidePaneVisibilityContext) {
      sidePaneContext = context;
      invalidate();
      return () => {
        if (sidePaneContext !== context) return;
        sidePaneContext = undefined;
        invalidate();
      };
    },
  };
}
