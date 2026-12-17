import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import fastifySSE from '@fastify/sse';
import { EventStore } from './event-store.ts';
import { SessionDirectory } from './session-directory.ts';
import { NativeObserver } from './observer.ts';
import { createAgentToolExecutor } from './agent-tools.ts';
import serveStatic from '@fastify/static';
import { type Session, type SessionList } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { PierPlugin } from '@ai-pier/core/plugin';
import { normalizePublicBasePath } from './config.ts';
import { pluginServer } from './plugin-server.ts';
import {
  formatPluginRemediationHint,
  type PluginLoadFailure,
  type PluginManagement,
} from './plugins.ts';
import { type SessionIsolationMetadata, type SessionPermissionLock } from './journal.ts';
import { createMemoryHubEventBus, type HubEventBus } from './storage/event-bus.ts';
import type { EventStoreInput } from './storage/event-types.ts';
import { asEventStorage, asJournalStorage } from './storage/sqlite.ts';
import type { JournalStoreInput, PierHubStorage } from './storage/types.ts';
import { ProviderStore } from './provider-store.ts';
import websocket from '@fastify/websocket';
import { DeviceHub } from './device-hub.ts';
import { maxDeviceFrame } from './device-wire.ts';
import type { DeviceNode } from './device-node.ts';
import { NodePluginRuntime } from './node-plugin-runtime.ts';
import { channel } from 'node:diagnostics_channel';
import { type LocalBrowserApproval } from './local-browser-approval.ts';
import {
  normalizeAllowedOrigins,
  prepareServiceTokens,
  resolveSessionOwner,
  type HubAuthPolicy,
  type HubEventListener,
  type HubPrincipal,
} from './hub-policy.ts';
import { createSessionState } from './server/session-state.ts';
import { createAccessPolicy } from './server/access.ts';
import { createPluginStreams } from './server/plugin-streams.ts';
import { createSessionHooks } from './server/session-hooks.ts';
import { createPluginHost } from './server/plugin-host.ts';
import { createPluginBindings } from './server/plugin-bindings.ts';
import { registerPublicRoutes } from './server/public.ts';
import { registerAuthentication } from './server/authentication.ts';
import { registerAttentionRoutes } from './server/attention.ts';
import { registerProviderRoutes } from './server/providers.ts';
import { registerDeviceRoutes } from './server/devices.ts';
import { registerWorkspaceRoutes } from './server/workspace.ts';
import { registerCatalogRoutes } from './server/catalog.ts';
import { registerCreateRoutes } from './server/create.ts';
import { registerMessageRoutes } from './server/messages.ts';
import { registerForkRoutes } from './server/fork.ts';
import { registerTurnRoutes } from './server/turns.ts';
import { registerShareRoutes } from './server/shares.ts';
import { registerPluginRoutes } from './server/plugins.ts';
export interface ServerDependencies {
  service: PierService;
  journal: JournalStoreInput;
  /** Optional Hub storage container owned by this server (checked by `/readyz` and closed on shutdown). */
  storage?: PierHubStorage;
  /** Optional explicit EventStore / EventStorage override (defaults to `storage.events` or local SQLite). */
  events?: EventStoreInput;
  /** Optional explicit HubEventBus override (defaults to `storage.eventBus` or in-memory bus). */
  eventBus?: HubEventBus;
  providers?: ProviderStore;
  webRoot?: string;
  logLevel?: string;
  hub?: DeviceHub;
  node?: DeviceNode;
  tls?: { key: Buffer; cert: Buffer };
  localBrowserApproval?: LocalBrowserApproval;
  policy?: HubAuthPolicy;
  onEvent?: HubEventListener;
  /** Optional provider returning an auto-detected remote HTTPS origin (e.g. Tailscale Serve) for hub pairing UI. */
  suggestOrigin?: () => Promise<string | undefined>;
  plugins?: readonly PierPlugin[];
  /** Non-fatal plugin load failures captured before server startup (exposed for structured logs & diagnostics). */
  pluginFailures?: readonly PluginLoadFailure[];
  /** Only a standalone CLI host owns the persistent plugin configuration. */
  pluginManagement?: PluginManagement;
  /** Optional version reported by `GET /healthz` (falls back to package.json). */
  version?: string;
  /** Optional predicate returning true while the host process is draining for graceful shutdown. */
  isShuttingDown?: () => boolean;
  /** Optional public base path prefix when deployed behind a subpath reverse proxy (e.g. `'/pier-hub'`). */
  publicBasePath?: string;
  /** Whether to trust `X-Forwarded-Prefix` and `X-Forwarded-Proto` from a reverse proxy (default `false`). */
  trustForwardedPrefix?: boolean;
}
function readDefaultServerVersion(): string {
  for (const rel of ['../../../package.json', '../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
        version?: unknown;
      };
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try next candidate */
    }
  }
  return '0.0.0-dev';
}

function createRuntime({
  service,
  journal: journalInput,
  storage,
  events: eventsInput,
  eventBus: eventBusInput,
  providers,
  webRoot,
  logLevel,
  hub,
  node,
  tls,
  localBrowserApproval,
  policy,
  onEvent,
  suggestOrigin,
  plugins = [],
  pluginFailures = [],
  pluginManagement,
  version,
  isShuttingDown,
  publicBasePath,
  trustForwardedPrefix,
}: ServerDependencies) {
  const journal = asJournalStorage(journalInput);
  const normalizedPublicBasePath = normalizePublicBasePath(publicBasePath);
  const serverVersion = version?.trim() || readDefaultServerVersion();
  const allowedOrigins = normalizeAllowedOrigins(policy?.allowedOrigins);
  const serviceTokens = prepareServiceTokens(policy?.serviceTokens);
  const providerStore = providers ?? new ProviderStore(journal.directory, process.env);
  const app = Fastify({
    genReqId: () => randomUUID(),
    ...(tls && { https: tls }),
    logger: logLevel
      ? {
          level: logLevel,
          redact: ['req.headers.authorization', 'req.headers["x-pier-mcp-session-credential"]'],
          serializers: {
            // The search string can contain a user's topic. Keep routing and timing in access logs.
            req: (req) => ({
              method: req.method,
              url: req.url?.split('?', 1)[0],
              host: req.host,
              remoteAddress: req.ip,
            }),
          },
        }
      : false,
    bodyLimit: 512 * 1024,
    routerOptions: { maxParamLength: 256 },
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const startupPluginFailures: PluginLoadFailure[] = pluginFailures.map((failure) => {
    const target = failure.id ?? failure.module;
    return {
      ...failure,
      hint: failure.hint ?? formatPluginRemediationHint(target),
      stage: failure.stage ?? 'load',
    };
  });
  const routePluginFailures: PluginLoadFailure[] = [];
  for (const failure of startupPluginFailures) {
    app.log.warn(
      {
        pluginId: failure.id ?? null,
        module: failure.module,
        stage: failure.stage,
        error: failure.error,
        hint: failure.hint,
      },
      'pier.plugin.load_failed',
    );
  }
  const nativeDiagnostics = [
    'ai-pier.device.sync',
    'ai-pier.codex.transport',
    'ai-pier.codex.observation',
    'ai-pier.claude.native',
    'ai-pier.claude.stream',
  ].map((name) => {
    const source = channel(name);
    const listener = (event: unknown) =>
      app.log.warn({ source: name, event }, 'pier.native.diagnostic');
    source.subscribe(listener);
    return () => source.unsubscribe(listener);
  });
  const historyDiagnostics = channel('ai-pier.claude.history');
  const logHistory = (event: unknown) => app.log.debug({ event }, 'pier.claude.history');
  historyDiagnostics.subscribe(logHistory);
  nativeDiagnostics.push(() => historyDiagnostics.unsubscribe(logHistory));
  const operationDiagnostics = channel('ai-pier.operation');
  const logOperation = (event: unknown) => app.log.warn({ event }, 'pier.operation.unconfirmed');
  operationDiagnostics.subscribe(logOperation);
  nativeDiagnostics.push(() => operationDiagnostics.unsubscribe(logOperation));
  const deviceDiagnostics = channel('ai-pier.device.link');
  const logDevice = (event: unknown) => app.log.warn({ event }, 'pier.device.handshake_failed');
  deviceDiagnostics.subscribe(logDevice);
  nativeDiagnostics.push(() => deviceDiagnostics.unsubscribe(logDevice));
  const ownsEvents = !eventsInput && !storage?.events;
  const events = asEventStorage(
    eventsInput ?? storage?.events ?? new EventStore(journal.directory),
  );
  const ownsEventBus = !eventBusInput && !storage?.eventBus;
  const eventBus = eventBusInput ?? storage?.eventBus ?? createMemoryHubEventBus();
  const shutdown = new AbortController();
  function annotateSession(
    session: Session,
    isolations: ReadonlyMap<string, SessionIsolationMetadata>,
    locks: ReadonlyMap<string, SessionPermissionLock>,
    titles: ReadonlyMap<string, string>,
  ): Session {
    const meta = isolations.get(session.id);
    const lock = locks.get(session.id);
    const customTitle = titles.get(session.id);
    if (!meta && !lock && customTitle === undefined) return session;
    return {
      ...session,
      ...(customTitle !== undefined && { title: customTitle, customTitle }),
      ...(meta && { visibility: meta.visibility }),
      ...(meta?.ephemeral && { ephemeral: true }),
      ...(lock && { maxPermissionMode: lock.maxPermissionMode }),
    };
  }

  async function annotateCatalog<T extends SessionList>(list: T): Promise<T> {
    const [isolations, locks, titles] = await Promise.all([
      journal.allSessionIsolations(),
      journal.allSessionPermissionLocks(),
      journal.allSessionTitles(),
    ]);
    if (!isolations.size && !locks.size && !titles.size) return list;
    return {
      ...list,
      sessions: list.sessions.map((s) => annotateSession(s, isolations, locks, titles)),
    };
  }

  const directory = new SessionDirectory(events, service, shutdown.signal, (list) =>
    annotateCatalog(list),
  );
  const localDeviceId = hub?.store.id ?? hostname();
  const localDeviceName = hub?.store.name ?? hostname();
  const localNodeRuntime = new NodePluginRuntime({
    deviceId: localDeviceId,
    deviceName: localDeviceName,
    stateDir: journal.directory,
    plugins,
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
  const observer = new NativeObserver(events, service, app.log);
  app.addHook('onReady', async () => {
    if (ownsEventBus) await eventBus.init();
    const reclassified = await events.alignSourceAgents(service.sourceAgents);
    if (reclassified) app.log.info({ reclassified }, 'pier.sources.reclassified');
    observer.start();
  });
  app.addHook('preClose', async () => {
    events.stopStreams?.();
    shutdown.abort();
  });
  const expected = Buffer.from('Bearer ' + journal.token);
  const internalAgentSecret = randomBytes(32).toString('base64url');
  const internalAgentSecretBuf = Buffer.from(internalAgentSecret);
  const internalPrincipals = new Map<string, HubPrincipal>();
  const executeAgentTool = createAgentToolExecutor(app, journal.token, (context) => {
    const principal =
      context?.principal ??
      (context?.ownerId ? { id: context.ownerId, role: 'user' as const } : undefined);
    const baseHeaders: Record<string, string> = {
      'x-pier-internal-secret': internalAgentSecret,
      'x-pier-agent-tool': '1',
    };
    if (!principal || principal.role === 'admin') return { headers: baseHeaders };
    const nonce = randomBytes(16).toString('base64url');
    internalPrincipals.set(nonce, principal);
    return {
      headers: {
        ...baseHeaders,
        'x-pier-internal-principal': nonce,
      },
      cleanup: () => {
        internalPrincipals.delete(nonce);
      },
    };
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
  const unsubscribeOnEvent = onEvent
    ? events.subscribe(({ cwd, event }) => {
        void (async () => {
          const sessionOwner = event.sessionId
            ? await resolveSessionOwner(hub, event.sessionId)
            : {};
          const ownerId = event.ownerId ?? sessionOwner.ownerId;
          await onEvent(event, {
            cwd,
            ...(sessionOwner.deviceId && { deviceId: sessionOwner.deviceId }),
            ...(ownerId && { ownerId }),
            ...(event.pluginId && { pluginId: event.pluginId }),
          });
        })().catch((err) => {
          app.log.warn(
            { error: err instanceof Error ? err.message : String(err) },
            'pier.hub.event_listener_failed',
          );
        });
      })
    : undefined;

  return {
    service,
    storage,
    webRoot,
    hub,
    node,
    localBrowserApproval,
    policy,
    suggestOrigin,
    pluginManagement,
    isShuttingDown,
    journal,
    serverVersion,
    maintenanceListeners: new Set<
      (notice?: import('@ai-pier/core').DeviceMaintenance) => Promise<void>
    >(),
    allowedOrigins,
    serviceTokens,
    providerStore,
    app,
    routePluginFailures,
    nativeDiagnostics,
    ownsEvents,
    events,
    ownsEventBus,
    eventBus,
    shutdown,
    directory,
    localDeviceId,
    localDeviceName,
    localNodeRuntime,
    pluginAllowCallFrom,
    publishBusMessage,
    unsubscribeBusEvents,
    unsubscribeBusDirectory,
    unsubscribeBusDeviceStatus,
    observer,
    expected,
    internalAgentSecret,
    internalAgentSecretBuf,
    internalPrincipals,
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
export type HostContext = HookContext & ReturnType<typeof createPluginHost>;
export type ServerContext = HostContext & ReturnType<typeof createPluginBindings>;

export function buildServer(dependencies: ServerDependencies) {
  const runtime = createRuntime(dependencies);
  const state = { ...runtime, ...createSessionState(runtime) };
  const access = { ...state, ...createAccessPolicy(state) };
  const streams = { ...access, ...createPluginStreams(access) };
  const hooks = { ...streams, ...createSessionHooks(streams) };
  const host = { ...hooks, ...createPluginHost(hooks) };
  const context = { ...host, ...createPluginBindings(host) };
  registerPublicRoutes(context);

  const {
    service,
    storage,
    webRoot,
    hub,
    node,
    journal,
    providerStore,
    app,
    nativeDiagnostics,
    ownsEvents,
    events,
    ownsEventBus,
    eventBus,
    localNodeRuntime,
    unsubscribeBusEvents,
    unsubscribeBusDirectory,
    unsubscribeBusDeviceStatus,
    observer,
    registry,
    unsubscribeOnEvent,
    activePluginWsConnections,
    pluginStreamTickets,
    unsubscribeDeviceDisconnect,
  } = context;
  app.register(
    async (api) => {
      registerAuthentication(api, context);
      registerAttentionRoutes(api, context);
      registerProviderRoutes(api, context);
      await api.register(fastifySSE.default);
      registerDeviceRoutes(api, context);
      registerWorkspaceRoutes(api, context);
      registerCatalogRoutes(api, context);
      registerCreateRoutes(api, context);
      registerMessageRoutes(api, context);
      registerForkRoutes(api, context);
      registerTurnRoutes(api, context);
      registerShareRoutes(api, context);
      await registerPluginRoutes(api, context);
    },
    { prefix: '/api' },
  );

  if (webRoot) {
    if (!existsSync(join(webRoot, 'index.html')))
      throw new Error('缺少 Web 构建产物，请先运行 pnpm build');
    app.register(serveStatic, { root: webRoot });
  }
  app.addHook('onClose', async () => {
    try {
      unsubscribeDeviceDisconnect?.();
      for (const entry of [...activePluginWsConnections]) {
        entry.revoke(1001, 'server stopping');
      }
      activePluginWsConnections.clear();
      pluginStreamTickets.clear();
      await registry.close(app);
      await node?.close();
      await localNodeRuntime.close();
      await observer.close();
      await service.close();
      await hub?.close();
      await providerStore.close();
    } finally {
      unsubscribeOnEvent?.();
      unsubscribeBusEvents();
      unsubscribeBusDirectory?.();
      unsubscribeBusDeviceStatus?.();
      for (const unsubscribe of nativeDiagnostics) unsubscribe();
      if (ownsEventBus) await eventBus.close();
      if (ownsEvents) await events.close();
      if (storage) {
        await storage.close();
      } else {
        await journal.close();
        await hub?.store.close();
      }
    }
  });
  return app;
}
