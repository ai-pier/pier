import type { ServerContext } from '../server.ts';

/**
 * Bind daemon shutdown cleanup onto the three-phase `ShutdownPhases` lifecycle:
 * - `begin`: synchronously flips `draining = true` before Fastify schedules `preClose`,
 *   immediately rejecting new HTTP write requests with `503 server_shutting_down`
 *   while letting already-admitted in-flight requests finish.
 * - `beforeTransport`: stops long-lived streams/WebSockets, disposes plugins, runs
 *   optional `onPreClose` (e.g. runtime broker detach), and sweeps idle sockets.
 * - `afterTransport`: tears down nodes, observers, services, hubs, buses, and storage
 *   after the HTTP/WS transport has finished closing.
 */
export function registerServerShutdown(context: ServerContext): void {
  const {
    app,
    shutdown,
    shutdownPhases,
    onPreClose,
    events,
    ownsEvents,
    sessionSearch,
    eventBus,
    ownsEventBus,
    storage,
    journal,
    hub,
    node,
    uplinkManager,
    lanTls,
    service,
    observer,
    providerStore,
    quotaStore,
    quotaExhaustions,
    ownsQuotaExhaustions,
    unsubscribeQuotaExhaustions,
    localNodeRuntime,
    registry,
    nativeDiagnostics,
    unsubscribeOnEvent,
    unsubscribeBusEvents,
    unsubscribeBusDirectory,
    unsubscribeBusDeviceStatus,
    unsubscribeDeviceDisconnect,
    closePluginSubscriptions,
    closeSessionHooks,
    sessionQueue,
    activePluginWsConnections,
    pluginStreamTickets,
  } = context;

  shutdownPhases.register(
    'beforeTransport',
    'stop-streams-and-abort',
    () => {
      sessionQueue.close();
      events.stopStreams?.();
      shutdown.abort();
    },
    10,
  );

  if (lanTls) {
    shutdownPhases.register(
      'beforeTransport',
      'lan-tls-listener',
      async () => {
        await lanTls.close();
      },
      15,
    );
  }

  shutdownPhases.register(
    'beforeTransport',
    'close-plugin-ws-and-subscriptions',
    () => {
      closePluginSubscriptions();
      unsubscribeDeviceDisconnect?.();
      for (const entry of [...activePluginWsConnections]) {
        entry.revoke(1001, 'server stopping');
      }
      activePluginWsConnections.clear();
      pluginStreamTickets.clear();
      for (const socket of app.websocketServer.clients) {
        socket.terminate();
      }
    },
    20,
  );

  shutdownPhases.register(
    'beforeTransport',
    'dispose-plugins',
    async () => {
      await registry.close(app);
    },
    30,
  );

  shutdownPhases.register(
    'beforeTransport',
    'pre-close-callback',
    async () => {
      await onPreClose?.();
    },
    40,
  );

  shutdownPhases.register(
    'beforeTransport',
    'sweep-idle-connections',
    () => {
      if (!app.server.listening) return;
      app.server.closeIdleConnections();
      const closeIdle = setInterval(() => {
        app.server.closeIdleConnections();
      }, 50).unref();
      app.server.once('close', () => clearInterval(closeIdle));
    },
    50,
  );

  shutdownPhases.register(
    'afterTransport',
    'device-node',
    async () => {
      await node?.close();
    },
    10,
  );

  if (uplinkManager) {
    shutdownPhases.register(
      'afterTransport',
      'uplink-manager',
      async () => {
        await uplinkManager.close();
      },
      12,
    );
  }

  shutdownPhases.register(
    'afterTransport',
    'local-node-plugins',
    async () => {
      await localNodeRuntime.close();
    },
    20,
  );

  shutdownPhases.register(
    'afterTransport',
    'native-observer',
    async () => {
      await observer.close();
    },
    30,
  );

  shutdownPhases.register(
    'afterTransport',
    'service',
    async () => {
      await service.close();
    },
    40,
  );

  shutdownPhases.register(
    'afterTransport',
    'device-hub',
    async () => {
      await hub?.close();
    },
    50,
  );

  shutdownPhases.register(
    'afterTransport',
    'provider-store',
    async () => {
      providerStore.setDaemonOriginProvider(undefined);
      await providerStore.close();
    },
    60,
  );

  shutdownPhases.register(
    'afterTransport',
    'unsubscribe-quota-exhaustions',
    () => {
      unsubscribeQuotaExhaustions();
    },
    69,
  );
  if (quotaStore) {
    shutdownPhases.register(
      'afterTransport',
      'quota-store',
      () => {
        quotaStore.close();
      },
      70,
    );
  }
  if (ownsQuotaExhaustions) {
    shutdownPhases.register(
      'afterTransport',
      'quota-exhaustions',
      () => {
        quotaExhaustions.close();
      },
      71,
    );
  }

  shutdownPhases.register(
    'afterTransport',
    'unsubscribe-hooks-and-diagnostics',
    () => {
      unsubscribeOnEvent?.();
      closeSessionHooks();
      unsubscribeBusEvents();
      unsubscribeBusDirectory?.();
      unsubscribeBusDeviceStatus?.();
      for (const unsubscribe of nativeDiagnostics) unsubscribe();
    },
    80,
  );

  shutdownPhases.register(
    'afterTransport',
    'session-search',
    async () => {
      await sessionSearch.close();
    },
    85,
  );

  shutdownPhases.register(
    'afterTransport',
    'event-bus-and-events',
    async () => {
      if (ownsEventBus) await eventBus.close();
      if (ownsEvents) await events.close();
    },
    90,
  );

  shutdownPhases.register(
    'afterTransport',
    'storage',
    async () => {
      if (storage) {
        await storage.close();
      } else {
        await journal.close();
        await hub?.store.close();
      }
    },
    100,
  );

  const rawClose = app.close.bind(app);
  app.close = ((...args: Parameters<typeof rawClose>) => {
    shutdownPhases.runBegin();
    return rawClose(...args);
  }) as typeof app.close;

  app.addHook('preClose', async () => {
    await shutdownPhases.runBeforeTransport();
  });
  app.addHook('onClose', async () => {
    await shutdownPhases.runAfterTransport();
  });
}
