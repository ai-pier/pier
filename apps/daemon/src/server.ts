import { QuotaStore } from './quota-store.ts';
import { DeviceQuotaService } from './quota-service.ts';
import { createServerQuotaExhaustions, type QuotaExhaustionStore } from './quota-exhaustion.ts';
import { registerQuotaAttributionRoutes } from './server/quota-attribution.ts';
import { registerQuotaOverviewRoutes } from './server/quota-overview.ts';
import { registerReadCursorRoutes } from './server/read-cursors.ts';
import { registerSessionTopologyRoutes } from './server/session-topology.ts';
import { registerSessionGroupRoutes } from './server/session-groups.ts';
import { SessionGroupService } from './session-groups/logical-target.ts';
import { SqliteSessionGroupStorage } from './storage/sqlite-session-groups.ts';
import { registerCapabilitiesRoutes } from './server/capabilities-routes.ts';
import { registerSessionActivityDailyRoutes } from './server/session-activity-daily.ts';
import { registerPluginStateRoutes } from './server/plugin-state.ts';
import { createSessionSummaryProjector } from './server/session-summary-projector.ts';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import fastifySSE from '@fastify/sse';
import { installAccessLogging } from './access-log.ts';
import { createServerLogger } from './server-logger.ts';
import { EventStore } from './event-store.ts';
import { SessionDirectory } from './session-directory.ts';
import { NativeObserver } from './observer.ts';
import { createAgentToolExecutor } from './agent-tools.ts';
import { createWebBuildIdReader, registerWebStatic } from './server/web-static.ts';
import type { SessionList } from '@ai-pier/core';
import { normalizePublicBasePath } from './config.ts';
import { pluginServer } from './plugin-server.ts';
import type { PluginLoadFailure } from './plugins.ts';
import { createWorkspaceRestart } from './workspace-restart.ts';
import { attachAutoUpdateToServer, registerAutoUpdateRoutes } from './auto-update-routes.ts';
import { registerDeviceAutoUpdateRoutes } from './device-auto-update-routes.ts';
import { annotateSession } from './session-annotations.ts';
import { createMemoryHubEventBus, type HubEventBus } from './storage/event-bus.ts';
import { asEventStorage, asJournalStorage } from './storage/sqlite.ts';
import { createServerSessionSearch } from './storage/session-search-backfill.ts';
import { setSendFailureDiagnosticSink } from './storage/send-failure-diagnostics.ts';
import { ProviderStore } from './provider-store.ts';
import websocket from '@fastify/websocket';
import { maxDeviceFrame } from './device-wire.ts';
import { NodePluginRuntime } from './node-plugin-runtime.ts';
import { bindHubEventListener } from './hub-event-dispatcher.ts';
import { resolveSessionOwner } from './hub-policy.ts';
import { normalizeAllowedOrigins, prepareServiceTokens } from './hub-policy.ts';
import { createHubOriginResolver } from './hub-origin-suggest.ts';
import type { ServerDependencies } from './server/types.ts';
export type { ServerDependencies };
import { createSessionState } from './server/session-state.ts';
import { createInternalAuth } from './server/internal-auth.ts';
import { createAccessPolicy } from './server/access.ts';
import { createPluginStreams } from './server/plugin-streams.ts';
import { resolveWorkspacePermissionSettings } from './server/permission-chain.ts';
import { createSessionHooks } from './server/session-hooks.ts';
import { createPluginHost } from './server/plugin-host.ts';
import { createPluginBindings } from './server/plugin-bindings.ts';
import { registerPublicRoutes } from './server/public.ts';
import { registerResponseCompression } from './server/compression.ts';
import { registerAuthentication } from './server/authentication.ts';
import { registerAttentionRoutes } from './server/attention.ts';
import { registerPrincipalStateRoutes } from './server/principal-state.ts';
import { registerProviderRoutes } from './server/providers.ts';
import { registerModelCatalogRoutes } from './server/model-catalog.ts';
import { registerDeviceRoutes } from './server/devices.ts';
import { registerUplinkRoutes } from './server/uplinks.ts';
import { UplinkManager } from './uplink-manager.ts';
import { registerWorkspaceRoutes } from './server/workspace.ts';
import { registerWorkspaceSettingsRoutes } from './server/workspace-settings.ts';
import { registerCatalogRoutes } from './server/catalog.ts';
import { registerSessionResolveRoutes } from './server/session-resolve.ts';
import { registerCreateRoutes } from './server/create.ts';
import { registerAttachmentRoutes } from './server/attachments.ts';
import { registerMessageRoutes } from './server/messages.ts';
import { registerQueueRoutes } from './server/queue.ts';
import { registerForkRoutes } from './server/fork.ts';
import { registerTurnRoutes } from './server/turns.ts';
import { registerShareRoutes } from './server/shares.ts';
import { registerPluginRoutes } from './server/plugins.ts';
import { registerDoctorRoutes } from './server/doctor.ts';
import { registerRuntimeBrokerRoutes } from './server/runtime-broker-routes.ts';
import { registerRoutingRoutes } from './server/routing.ts';
import { resolveServerLoopbackOrigin } from './server/daemon-origin.ts';
import { registerServerShutdown } from './server/shutdown.ts';
import { RoutingService } from './routing/service.ts';
import { createServerSessionQueue, type SessionQueueManager } from './session-queue-manager.ts';
import { SqliteRoutingPreferenceStore } from './routing/preference-store.ts';
import { PostgresRoutingPreferenceStore } from './routing/preference-store-postgres.ts';
import { formatRuntimeRemediationHint, type RuntimeLoadFailure } from './runtime-load.ts';
import {
  bindBrokerReconnectedRefresh,
  normalizeAndLogStartupFailures,
  readDefaultServerVersion,
  resolveServerShutdownPhases,
  subscribeNativeDiagnostics,
} from './server/runtime-helpers.ts';

function createRuntime({
  quota: quotaInput,
  quotaExhaustions: quotaExhaustionsInput,
  service,
  journal: journalInput,
  storage,
  events: eventsInput,
  eventBus: eventBusInput,
  sessionSearch: sessionSearchInput,
  searchBackfillDelayMs,
  providers,
  webRoot,
  logLevel,
  logFile,
  hub,
  node,
  tls,
  localBrowserApproval,
  policy,
  onEvent,
  publicOrigin,
  lanTls,
  suggestOrigin,
  plugins = [],
  pluginFailures = [],
  runtimeFailures = [],
  getRuntimeFailures,
  pluginManagement,
  runtimeManagement,
  runtimeBroker,
  canSelfRestart,
  triggerRestart,
  restartManagedDaemon,
  triggerAutoUpdate,
  autoUpdateScheduler,
  version,
  isShuttingDown,
  onPreClose,
  onAfterDrain,
  shutdownPhases: shutdownPhasesInput,
  shutdownBarrier,
  readinessChecks,
  drainTimeoutMs,
  publicBasePath,
  trustForwardedPrefix,
}: ServerDependencies) {
  const journal = asJournalStorage(journalInput);
  const workspacePermissionSettings = resolveWorkspacePermissionSettings(journal, storage?.driver);
  const normalizedPublicBasePath = normalizePublicBasePath(publicBasePath);
  const serverVersion = version?.trim() || readDefaultServerVersion(import.meta.url);
  const getWebBuildId = createWebBuildIdReader(webRoot);
  const allowedOrigins = normalizeAllowedOrigins(policy?.allowedOrigins);
  const serviceTokens = prepareServiceTokens(policy?.serviceTokens);
  const providerStore = providers ?? new ProviderStore(journal.directory, process.env);
  const loggerConfig = createServerLogger(logLevel, logFile);
  const app = Fastify({
    genReqId: () => randomUUID(),
    ...(tls && { https: tls }),
    ...loggerConfig,
    // Emit one combined access line (method/route/status/responseTime) instead of
    // Fastify's default "incoming request" + "request completed" pair.
    disableRequestLogging: true,
    // Keep /healthz alive and let our own draining guard return structured 503 server_shutting_down
    // for new writes and 503 shutting_down for /readyz during graceful shutdown.
    return503OnClosing: false,
    bodyLimit: 512 * 1024,
    routerOptions: { maxParamLength: 256 },
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const getDaemonOrigin = () => resolveServerLoopbackOrigin(app.server, Boolean(tls));
  providerStore.setDaemonOriginProvider(getDaemonOrigin);
  if (logLevel) installAccessLogging(app);
  // Route sanitized bare-send-failure facts (name/errno/stack) into the same
  // structured daemon log as every other pier.* event.
  setSendFailureDiagnosticSink((facts) => app.log.warn(facts, 'pier.send.failure'));
  const { startupPluginFailures, startupRuntimeFailures } = normalizeAndLogStartupFailures(
    app.log,
    pluginFailures,
    runtimeFailures,
  );
  const routePluginFailures: PluginLoadFailure[] = [];
  const nativeDiagnostics = subscribeNativeDiagnostics(app.log);
  const ownsEvents = !eventsInput && !storage?.events;
  const events = asEventStorage(
    eventsInput ?? storage?.events ?? new EventStore(journal.directory),
  );
  const ownsEventBus = !eventBusInput && !storage?.eventBus;
  const eventBus = eventBusInput ?? storage?.eventBus ?? createMemoryHubEventBus();
  const ownsSessionGroupStorage = !storage?.sessionGroups;
  const sessionGroupStorage =
    storage?.sessionGroups ?? new SqliteSessionGroupStorage(journal.directory);
  const shutdown = new AbortController();
  const shutdownPhases = resolveServerShutdownPhases({
    log: app.log,
    shutdownPhases: shutdownPhasesInput,
    shutdownBarrier,
    drainTimeoutMs,
    readinessChecks,
  });
  const isDraining = () =>
    shutdownPhases.draining || shutdown.signal.aborted || Boolean(isShuttingDown?.());
  const sessionSummaryProjector = createSessionSummaryProjector({
    events,
    sessionQueue: journal.sessionQueue,
  });
  async function annotateCatalog<T extends SessionList>(list: T): Promise<T> {
    const [isolations, locks, titles] = await Promise.all([
      journal.allSessionIsolations(),
      journal.allSessionPermissionLocks(),
      journal.allSessionTitles(),
    ]);
    const annotatedSessions =
      !isolations.size && !locks.size && !titles.size
        ? list.sessions
        : list.sessions.map((s) =>
            annotateSession(s, isolations.get(s.id), locks.get(s.id), titles.get(s.id)),
          );
    const projectedSessions = await sessionSummaryProjector.projectSessions(annotatedSessions);
    return {
      ...list,
      sessions: projectedSessions,
    };
  }
  const directory = new SessionDirectory(events, service, shutdown.signal, (list) =>
    annotateCatalog(list),
  );
  const sessionSearch = createServerSessionSearch({
    stateDir: journal.directory,
    override: sessionSearchInput,
    hubSearch: storage?.sessionSearch,
    service,
    directory,
    events,
    initialDelayMs: searchBackfillDelayMs,
    log: app.log,
  });
  const localDeviceId = hub?.store.id ?? node?.deviceId ?? hostname();
  const localDeviceName = hub?.store.name ?? node?.deviceName ?? hostname();
  const quotaStore = quotaInput ? undefined : new QuotaStore(journal.directory);
  const quota =
    quotaInput ??
    new DeviceQuotaService({
      deviceId: localDeviceId,
      service,
      store: quotaStore!,
      providers: providerStore.quotaReader(),
      diagnostic: (fields) => app.log.warn(fields, 'pier.quota.read_failed'),
    });
  const quotaExhaustionState = createServerQuotaExhaustions({
    directory: journal.directory,
    events,
    override: quotaExhaustionsInput,
    quotaBindings: () => service.quotaBindings(),
    onPublishError: (type, error) => {
      app.log.warn(
        { type, error: error instanceof Error ? error.message : String(error) },
        'pier.quota.event_publish_failed',
      );
    },
  });
  const localNodeRuntime = new NodePluginRuntime({
    quota,
    deviceId: localDeviceId,
    deviceName: localDeviceName,
    stateDir: journal.directory,
    plugins,
    listRuntimeRoots: () => service.runtimeRoots(),
    log(level, msg, fields) {
      if (fields) app.log[level](fields, msg);
      else app.log[level](msg);
    },
  });
  const pluginAllowCallFrom = new Map<string, ReadonlySet<string>>();
  for (const plugin of plugins) {
    if (plugin?.id && plugin.allowPluginCallFrom?.length) {
      pluginAllowCallFrom.set(plugin.id, new Set(plugin.allowPluginCallFrom));
    }
  }
  hub?.bindEvents(events);
  node?.bindEvents(events, directory);
  node?.bindQuota(quota);
  node?.bindNodePlugins(localNodeRuntime);
  const publishBusMessage = (message: Parameters<HubEventBus['publish']>[0]) => {
    void eventBus.publish(message).catch((error) => {
      if (!shutdown.signal.aborted) {
        app.log.warn(
          { type: message.type, error: error instanceof Error ? error.message : String(error) },
          'pier.event_bus.publish_failed',
        );
      }
    });
  };
  const sessionGroups = new SessionGroupService({
    storage: sessionGroupStorage,
    onGroupUpdated: (group) => {
      publishBusMessage({
        type: 'session_group.updated',
        groupId: group.groupId,
        activeSessionId: group.activeSessionId,
        revision: group.revision,
        authorizedSessionIds: group.memberSessionIds,
      });
    },
    onGroupDeleted: (deleted) => {
      publishBusMessage({
        type: 'session_group.deleted',
        groupId: deleted.groupId,
        previousActiveSessionId: deleted.previousActiveSessionId,
        previousMemberSessionIds: deleted.previousMemberSessionIds,
      });
    },
    logWarn: (fields, msg) => app.log.warn(fields, msg),
  });
  const unsubscribeBusEvents = events.subscribe(({ event }) => {
    publishBusMessage({
      type: 'event.appended',
      cursor: event.cursor,
      ...(event.sessionId && { sessionId: event.sessionId }),
      ...(event.source && { source: event.source }),
    });
  });
  const unsubscribeBusDirectory = events.subscribeDirectoryChanges?.((revision) => {
    publishBusMessage({ type: 'catalog.changed', revision });
  });
  const unsubscribeBusDeviceStatus = hub?.onDeviceStatusChange(({ deviceId, online, ownerId }) => {
    directory.invalidateSummary();
    publishBusMessage({
      type: 'device.status',
      deviceId,
      online,
      ...(ownerId && { ownerId }),
    });
  });
  // Register @fastify/websocket once at root scope so /api/device-link, /api/device-stream,
  // and plugin WebSocket routes share a single HTTP upgrade listener without double-routing.
  app.register(websocket, { options: { maxPayload: maxDeviceFrame } });
  const observer = new NativeObserver(events, service, app.log, undefined, {
    isShuttingDown: isDraining,
  });
  const unsubscribeBrokerReconnected = bindBrokerReconnectedRefresh(
    runtimeBroker,
    events,
    observer,
    isDraining,
  );
  app.addHook('onReady', async () => {
    if (ownsEventBus) await eventBus.init();
    if (ownsSessionGroupStorage) await sessionGroupStorage.init();
    await events.clearTransientRestartIssues?.();
    await service.loadOwnershipLedger();
    const reclassified = await events.alignSourceAgents(service.sourceAgents);
    if (reclassified) app.log.info({ reclassified }, 'pier.sources.reclassified');
    if (!service.ownershipEnabled) {
      observer.start();
      return;
    }
    // Cold ownership inventory may enumerate slow external runtimes; never block onReady.
    void service.initializeOwnership().then(
      () => {
        if (!shutdown.signal.aborted) observer.start();
      },
      (error) => {
        if (shutdown.signal.aborted) return;
        app.log.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'pier.ownership.startup_failed',
        );
        observer.start();
      },
    );
  });
  const expected = Buffer.from('Bearer ' + journal.token);
  const workspaceRestart = createWorkspaceRestart({
    stateDir: journal.directory,
    canSelfRestart,
    triggerRestart,
    restartManagedDaemon,
  });
  const uplinkManager = hub
    ? new UplinkManager({
        store: hub.store,
        service,
        journal,
        events,
        directory,
        providers: providerStore,
        quota,
        localNodeRuntime,
        autoUpdateScheduler,
        workspaceRestart,
        log(level, msg, fields) {
          if (fields) app.log[level](fields, msg);
          else app.log[level](msg);
        },
      })
    : undefined;
  const internalAuth = createInternalAuth();
  const executeAgentTool = createAgentToolExecutor(app, journal.token, (context) => {
    const principal =
      context?.principal ??
      (context?.ownerId ? { id: context.ownerId, role: 'user' as const } : undefined);
    return internalAuth.agentToolAuth(principal);
  });
  const registry = pluginServer(plugins, journal.token, {
    publicBasePath: normalizedPublicBasePath,
    trustForwardedPrefix,
  });
  const collectPluginFailures = async (): Promise<PluginLoadFailure[]> => {
    await localNodeRuntime.init();
    return [
      ...startupPluginFailures,
      ...localNodeRuntime.failures(),
      ...registry.failures(),
      ...routePluginFailures,
    ];
  };
  const collectRuntimeFailures = (): readonly RuntimeLoadFailure[] => {
    const source = getRuntimeFailures ? getRuntimeFailures() : startupRuntimeFailures;
    return source.map((failure) => ({
      ...failure,
      hint: failure.hint || formatRuntimeRemediationHint(failure.stage),
    }));
  };
  const unsubscribeOnEvent = onEvent
    ? bindHubEventListener({ events, hub, onEvent, log: app.log })
    : undefined;
  const resolveSuggestedOrigin = createHubOriginResolver({
    publicOrigin,
    lanHttpsOrigin: () => lanTls?.origin(),
    trustForwardedPrefix,
    publicBasePath: normalizedPublicBasePath,
    fallbackSuggest: suggestOrigin,
  });

  return {
    workspacePermissionSettings,
    quota,
    service,
    storage,
    webRoot,
    hub,
    node,
    uplinkManager,
    localBrowserApproval,
    policy,
    lanTls,
    trustForwardedPrefix,
    publicBasePath: normalizedPublicBasePath,
    resolveSuggestedOrigin,
    pluginManagement,
    runtimeManagement,
    runtimeBroker,
    workspaceRestart,
    canSelfRestart,
    triggerAutoUpdate,
    autoUpdateScheduler,
    isShuttingDown,
    isDraining,
    onPreClose,
    onAfterDrain,
    shutdownPhases,
    quotaStore,
    quotaExhaustions: quotaExhaustionState.store,
    ownsQuotaExhaustions: quotaExhaustionState.ownsStore,
    unsubscribeQuotaExhaustions: quotaExhaustionState.unsubscribe,
    journal,
    serverVersion,
    getWebBuildId,
    maintenanceListeners: new Set<
      (notice?: import('@ai-pier/core').DeviceMaintenance) => Promise<void>
    >(),
    allowedOrigins,
    serviceTokens,
    providerStore,
    getDaemonOrigin,
    app,
    routePluginFailures,
    runtimeFailures: startupRuntimeFailures,
    collectRuntimeFailures,
    nativeDiagnostics,
    ownsEvents,
    events,
    ownsEventBus,
    eventBus,
    sessionGroups,
    sessionGroupStorage,
    ownsSessionGroupStorage,
    shutdown,
    directory,
    sessionSearch,
    sessionSummaryProjector,
    localDeviceId,
    localDeviceName,
    localNodeRuntime,
    pluginAllowCallFrom,
    publishBusMessage,
    unsubscribeBusEvents,
    unsubscribeBusDirectory,
    unsubscribeBusDeviceStatus,
    unsubscribeBrokerReconnected,
    observer,
    expected,
    ...internalAuth,
    executeAgentTool,
    registry,
    collectPluginFailures,
    unsubscribeOnEvent,
  };
}
export type ServerRuntime = ReturnType<typeof createRuntime>;
export type SessionContext = ServerRuntime & ReturnType<typeof createSessionState>;
export type AccessContext = SessionContext & ReturnType<typeof createAccessPolicy>;
export type StreamContext = AccessContext & ReturnType<typeof createPluginStreams>;
export type HookContext = StreamContext & ReturnType<typeof createSessionHooks>;
export type RoutingContext = HookContext & {
  routingService: RoutingService;
  sessionQueue: SessionQueueManager;
};
export type HostContext = RoutingContext & ReturnType<typeof createPluginHost>;
export type ServerContext = HostContext & ReturnType<typeof createPluginBindings>;

export function buildServer(dependencies: ServerDependencies) {
  const runtime = createRuntime(dependencies);
  const state = { ...runtime, ...createSessionState(runtime) };
  const access = { ...state, ...createAccessPolicy(state) };
  const streams = { ...access, ...createPluginStreams(access) };
  const hooks = { ...streams, ...createSessionHooks(streams) };
  const pgDb = hooks.storage?.pluginDatabase;
  const pgPrefStore = pgDb ? new PostgresRoutingPreferenceStore(pgDb) : undefined;
  const preferenceStore = pgPrefStore ?? new SqliteRoutingPreferenceStore(hooks.journal.directory);
  const routingService = new RoutingService({
    stateDir: hooks.journal.directory,
    localDeviceId: hooks.localDeviceId,
    service: hooks.service,
    providerStore: hooks.providerStore,
    quota: hooks.quota,
    quotaExhaustions: hooks.quotaExhaustions,
    preferenceStore,
    ...(pgPrefStore && { initStore: () => pgPrefStore.init() }),
    quotaOverviewProviders: hooks.quotaOverviewProviders,
    scopeAuthorizers: hooks.routingScopeAuthorizers,
    getPrincipal: (request) =>
      request && typeof request === 'object' ? hooks.principals.get(request) : undefined,
    resolveSessionOwner: async (sessionId) => {
      const remoteOwner = (await resolveSessionOwner(hooks.hub, sessionId)).ownerId;
      if (remoteOwner) return remoteOwner;
      return (await hooks.journal.sessionIsolation(sessionId))?.delegatedOwnerId;
    },
    isRemoteDevice: hooks.isRemoteDevice,
    assertDeviceOwner: (request, deviceId) =>
      hooks.assertDeviceOwner(request as import('fastify').FastifyRequest, deviceId),
    requireAdmin: (request) => hooks.requireAdmin(request as object),
  });
  const sessionQueue = createServerSessionQueue(hooks, routingService);
  const routingCtx: RoutingContext = { ...hooks, routingService, sessionQueue };
  const host = { ...routingCtx, ...createPluginHost(routingCtx) };
  const context = { ...host, ...createPluginBindings(host) };
  // Register HTTP admission & ALS lease tracking BEFORE auto-update hooks so restart-freeze 503
  // responses inherit CORS/security headers and allow in-flight ALS internal child calls to finish.
  registerPublicRoutes(context);
  const resolvedAutoUpdateScheduler = attachAutoUpdateToServer(context);
  if (
    context.node &&
    (!context.node.hasAutoUpdateScheduler() || dependencies.autoUpdateScheduler)
  ) {
    context.node.bindAutoUpdate(resolvedAutoUpdateScheduler, context.workspaceRestart);
  }
  context.uplinkManager?.bindAutoUpdate(resolvedAutoUpdateScheduler, context.workspaceRestart);
  const isRestartFreezeActive = () => resolvedAutoUpdateScheduler.isRestartFreezeActive();
  registerResponseCompression(context.app);

  const { webRoot, app, onPluginsReady } = context;
  app.addHook('onReady', async () => {
    await routingService.ensureReady();
    await onPluginsReady();
    await context.sessionGroups.reconcilePendingSyncIntents();
    await sessionQueue.start();
    await context.uplinkManager?.start();
    context.sessionSearch.start();
  });
  app.register(
    async (api) => {
      registerAuthentication(api, context);
      registerAttentionRoutes(api, context);
      registerProviderRoutes(api, context);
      registerModelCatalogRoutes(api, context);
      await api.register(fastifySSE.default);
      registerDeviceRoutes(api, context, (phase) => {
        resolvedAutoUpdateScheduler.notifyMaintenancePhase(phase);
        if (phase === 'restarting') {
          for (const entry of [...context.activePluginWsConnections]) {
            entry.revoke(1012, 'daemon_restarting_for_update');
          }
        }
      });
      registerUplinkRoutes(api, context);
      registerWorkspaceRoutes(api, context);
      registerWorkspaceSettingsRoutes(api, context);
      registerCatalogRoutes(api, context);
      registerReadCursorRoutes(api, context);
      registerPrincipalStateRoutes(api, context);
      registerSessionTopologyRoutes(api, context);
      registerSessionGroupRoutes(api, context);
      registerCapabilitiesRoutes(api, context);
      registerSessionActivityDailyRoutes(api, context);
      registerPluginStateRoutes(api, context);
      registerSessionResolveRoutes(api, context);
      registerQuotaAttributionRoutes(api, context);
      registerQuotaOverviewRoutes(api, context);
      registerCreateRoutes(api, context);
      await registerAttachmentRoutes(api, context);
      registerMessageRoutes(api, context);
      registerQueueRoutes(api, context);
      registerForkRoutes(api, context);
      registerTurnRoutes(api, context);
      registerShareRoutes(api, context);
      registerDoctorRoutes(api, context);
      registerRuntimeBrokerRoutes(api, context);
      registerRoutingRoutes(api, context);
      registerAutoUpdateRoutes(
        api,
        context.requireAdmin,
        resolvedAutoUpdateScheduler,
        context.workspaceRestart,
      );
      registerDeviceAutoUpdateRoutes(api, context, resolvedAutoUpdateScheduler);
      await registerPluginRoutes(api, context, isRestartFreezeActive);
    },
    { prefix: '/api' },
  );

  if (webRoot) {
    if (!existsSync(join(webRoot, 'index.html')))
      throw new Error('缺少 Web 构建产物，请先运行 pnpm build');
    registerWebStatic(app, webRoot, {
      publicBasePath: context.publicBasePath,
      trustForwardedPrefix: context.trustForwardedPrefix,
    });
  }
  registerServerShutdown(context);
  return app;
}
