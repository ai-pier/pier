import type { Session } from '@ai-pier/core';
import type {
  HostSessionMountHandle,
  HostSessionMountOptions,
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
import {
  createRetryFailedPlugins,
  DEFERRED_BUNDLE_BYTES_THRESHOLD,
  loadRemotePluginWave,
  MAX_CONCURRENT_PLUGIN_IMPORTS,
  readActiveViewTarget,
  viewTargetsPlugin,
  yieldToMain,
  type LoadableWebPluginModule,
  type RemoteWebPluginEntry,
  type RemoteWaveLoaderContext,
} from './web-plugin-loader.ts';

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
    | 'previewSession'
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
  mountHostSession?(
    options: HostSessionMountOptions,
    context?: { pluginId: string },
  ): HostSessionMountHandle;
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
  /** Optional initial active workspace view key (e.g. from `?view=<plugin>:<view>`). */
  initialView?: string;
  /** Optional module loader override for deterministic unit testing. */
  loadRemoteModule?: (entryUrl: string) => Promise<LoadableWebPluginModule>;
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
  let activePriorityView = readActiveViewTarget(options.initialView);
  interface DiscoveryRunState {
    settled: boolean;
    pendingPluginIds: Set<string>;
    deferredQueue: RemoteWebPluginEntry[];
    promotedTasks: Promise<void>[];
    loaderContext?: RemoteWaveLoaderContext;
  }
  let activeRun: DiscoveryRunState | undefined;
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
      resolverCandidates: [],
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
      canPreviewSession: () => typeof actions.previewSession === 'function',
      previewSession: (sessionId) => actions.previewSession?.(sessionId),
      canMountHostSession: () => typeof actions.mountHostSession === 'function',
      mountHostSession: (opts, ctx) => actions.mountHostSession!(opts, ctx),
      initialActiveView: activePriorityView,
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

  function promoteMatchingDeferred(viewKey: string | undefined) {
    const run = activeRun;
    if (!viewKey || !run || run.deferredQueue.length === 0 || !run.loaderContext) return;
    const toPromote: RemoteWebPluginEntry[] = [];
    const remaining: RemoteWebPluginEntry[] = [];
    for (const entry of run.deferredQueue) {
      if (viewTargetsPlugin(viewKey, entry.id)) toPromote.push(entry);
      else remaining.push(entry);
    }
    if (toPromote.length === 0) return;
    run.deferredQueue = remaining;
    const task = loadRemotePluginWave(toPromote, 2, run.loaderContext);
    run.promotedTasks.push(task);
  }

  function prioritizeView(viewKey: string | undefined) {
    const normalized = viewKey?.trim() || undefined;
    if (normalized === activePriorityView) return;
    activePriorityView = normalized;
    promoteMatchingDeferred(normalized);
  }

  function setActiveView(viewKey: string | undefined) {
    const normalized = viewKey?.trim() || undefined;
    registry.methods.setActiveView(normalized);
    prioritizeView(normalized);
  }

  function isViewLoading(viewKey: string): boolean {
    const run = activeRun;
    if (!controller || !run) return false;
    if (!run.settled) return true;
    for (const id of run.pendingPluginIds) {
      if (viewTargetsPlugin(viewKey, id)) return true;
    }
    return false;
  }

  async function discover(signal: AbortSignal, run: DiscoveryRunState) {
    const allowed = (id: string) =>
      (!options.allowPlugins || options.allowPlugins.includes(id)) &&
      !options.denyPlugins?.includes(id);

    async function loadBuiltin(plugin: BuiltinWebPlugin) {
      if (signal.aborted || !allowed(plugin.id)) return;
      if (registry.pluginIds().includes(plugin.id)) {
        report(plugin.id, 'duplicate');
        return;
      }
      const { scope, host } = registry.create(plugin.id);
      try {
        if (!scope.active()) return;
        const dispose = await plugin.register(host);
        if (typeof dispose === 'function') scope.own(dispose);
        if (scope.active()) invalidate();
      } catch {
        scope.fail('register');
      }
    }

    for (const plugin of options.builtinPlugins ?? []) await loadBuiltin(plugin);
    if (signal.aborted) return;
    const plugins = await api.plugins({ signal });
    if (signal.aborted) return;

    const currentView = readActiveViewTarget(activePriorityView);
    const primaryWave: RemoteWebPluginEntry[] = [];
    const deferredWave: RemoteWebPluginEntry[] = [];
    for (const { id, web, version: pluginVersion } of plugins) {
      if (!web) continue;
      if (allowed(id)) run.pendingPluginIds.add(id);
      const entry: RemoteWebPluginEntry = { id, source: { ...web, version: pluginVersion } };
      const isOversized =
        typeof web.entryBytes === 'number' && web.entryBytes > DEFERRED_BUNDLE_BYTES_THRESHOLD;
      if (isOversized && !viewTargetsPlugin(currentView, id)) {
        deferredWave.push(entry);
      } else {
        primaryWave.push(entry);
      }
    }

    if (signal.aborted || activeRun !== run) return;
    run.settled = true;
    run.deferredQueue = deferredWave;
    run.promotedTasks = [];
    const loaderContext: RemoteWaveLoaderContext = {
      baseUrl: api.baseUrl,
      signal,
      allowed,
      hasPlugin: (id) => registry.pluginIds().includes(id),
      reportDuplicate: (id) => report(id, 'duplicate'),
      createScope: (id) => registry.create(id),
      invalidate,
      onSettled: (id) => {
        if (run.pendingPluginIds.delete(id) && !signal.aborted && activeRun === run) invalidate();
      },
      loadModule: options.loadRemoteModule,
    };
    run.loaderContext = loaderContext;
    invalidate();

    try {
      await loadRemotePluginWave(primaryWave, MAX_CONCURRENT_PLUGIN_IMPORTS, loaderContext);
      if (!signal.aborted && activeRun === run && run.deferredQueue.length > 0) {
        await yieldToMain(true);
        while (!signal.aborted && activeRun === run && run.deferredQueue.length > 0) {
          const batch = run.deferredQueue;
          run.deferredQueue = [];
          await loadRemotePluginWave(batch, 2, loaderContext);
        }
      }
      if (run.promotedTasks.length > 0) {
        await Promise.all(run.promotedTasks);
      }
    } finally {
      run.loaderContext = undefined;
      run.deferredQueue = [];
      run.promotedTasks = [];
      if (run.pendingPluginIds.size > 0) {
        run.pendingPluginIds.clear();
        if (!signal.aborted && activeRun === run) invalidate();
      }
    }
  }

  const retryFailedPlugins = createRetryFailedPlugins({
    canRun: () => Boolean(activeRun?.settled),
    getSignal: () => controller?.signal,
    isCurrentRun: () => Boolean(activeRun),
    getFailures: () => failures,
    reportDiscoveryFailure: () => report('discovery', 'discovery'),
    api,
    allowed: (id) =>
      (!options.allowPlugins || options.allowPlugins.includes(id)) &&
      !options.denyPlugins?.includes(id),
    hasPlugin: (id) => registry.pluginIds().includes(id),
    reportDuplicate: (id) => report(id, 'duplicate'),
    createScope: (id) => registry.create(id),
    invalidate,
    loadModule: options.loadRemoteModule,
  });

  function start() {
    if (controller) return ready;
    controller = new AbortController();
    const { signal } = controller;
    const run: DiscoveryRunState = {
      settled: false,
      pendingPluginIds: new Set<string>(),
      deferredQueue: [],
      promotedTasks: [],
    };
    activeRun = run;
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
    ready = discover(signal, run).catch(() => {
      run.settled = true;
      run.pendingPluginIds.clear();
      if (!signal.aborted && activeRun === run) report('discovery', 'discovery');
    });
    return ready;
  }
  function dispose() {
    const previous = controller;
    controller = undefined;
    activeRun = undefined;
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
    retryFailedPlugins,
    dispose,
    prioritizeView,
    isViewLoading,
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
    setActiveView,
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
