import type { DrainReport } from '../lifecycle/index.ts';
import { localNotice } from '../upgrade-state.ts';
import {
  hasHeldShutdownResource,
  RUNTIME_DEPENDENT_SHUTDOWN_RESOURCES,
  STORAGE_DEPENDENT_SHUTDOWN_RESOURCES,
} from './runtime-helpers.ts';
import type { ServerContext } from '../server.ts';

const MAINTENANCE_SSE_FLUSH_TIMEOUT_MS = 500;
const BROKER_DRAIN_PRE_DETACH_MS = 1_000;

/**
 * Bind daemon shutdown cleanup onto the three-phase `ShutdownPhases` lifecycle:
 * - `begin`: synchronously closes external intake via `shutdownPhases.barrier.stopIntake()`
 *   and flips `draining = true` before Fastify schedules `preClose`, immediately rejecting
 *   new external business requests with `503 server_shutting_down` + `Retry-After` while
 *   letting already-admitted in-flight requests (and their ALS child calls) finish.
 * - `beforeTransport` (`preClose`): broadcasts maintenance SSE, stops long-lived streams
 *   and WebSockets, closes LAN TLS intake, and sweeps idle keep-alive sockets. Never
 *   disposes plugins, detaches the runtime broker, or closes databases here!
 * - `afterTransport` (`onClose`): drains all remaining finite work leases first, then tears
 *   down in strict reverse dependency order: node/uplink -> observer -> search -> local
 *   plugins -> plugin registry -> runtime broker detach -> service -> hub -> stores -> storage.
 */
export function registerServerShutdown(context: ServerContext): void {
  const {
    app,
    shutdown,
    shutdownPhases,
    onPreClose,
    onAfterDrain,
    events,
    ownsEvents,
    sessionSearch,
    eventBus,
    ownsEventBus,
    sessionGroupStorage,
    ownsSessionGroupStorage,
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
    unsubscribeBrokerReconnected,
    unsubscribeDeviceDisconnect,
    unsubscribeWebSessionRevoked,
    closePluginSubscriptions,
    closeSessionHooks,
    routingService,
    sessionSummaryProjector,
    sessionQueue,
    maintenanceListeners,
    activePluginWsConnections,
    pluginStreamTickets,
  } = context;

  let drainReport: DrainReport | undefined;
  let brokerDetached = false;

  const detachBrokerOnce = async (): Promise<void> => {
    if (brokerDetached) return;
    brokerDetached = true;
    await onPreClose?.();
  };

  const drainActiveLeases = async (): Promise<DrainReport> => {
    if (drainReport) return drainReport;
    const fullTimeoutMs = shutdownPhases.barrier.getDrainTimeoutMs();
    if (
      onPreClose &&
      hasHeldShutdownResource(shutdownPhases.barrier, RUNTIME_DEPENDENT_SHUTDOWN_RESOURCES)
    ) {
      const startedAt = Date.now();
      const preDetachBudgetMs = Math.min(BROKER_DRAIN_PRE_DETACH_MS, fullTimeoutMs);
      const drainedBeforeDetach = await shutdownPhases.barrier.waitForIdle(preDetachBudgetMs);
      if (
        !drainedBeforeDetach &&
        hasHeldShutdownResource(shutdownPhases.barrier, RUNTIME_DEPENDENT_SHUTDOWN_RESOURCES)
      ) {
        app.log.warn(
          {
            remaining: shutdownPhases.barrier.activeCount(),
            elapsedMs: Math.max(0, Date.now() - startedAt),
            pending: shutdownPhases.barrier.snapshotPending(),
          },
          'pier.shutdown.broker_detach_drain_fallback',
        );
        await detachBrokerOnce();
      }
      const remainingTimeoutMs = Math.max(0, fullTimeoutMs - (Date.now() - startedAt));
      drainReport = await shutdownPhases.barrier.drain({ timeoutMs: remainingTimeoutMs });
    } else {
      drainReport = await shutdownPhases.barrier.drain();
    }
    if (drainReport.timedOut) {
      app.log.warn(
        {
          remaining: drainReport.remaining,
          elapsedMs: drainReport.elapsedMs,
          pending: drainReport.pending,
        },
        'pier.shutdown.drain_timeout',
      );
    }
    return drainReport;
  };

  const shouldSkipDisposeForHeldResources = (
    resourceLabel: string,
    dependentResources: readonly (typeof STORAGE_DEPENDENT_SHUTDOWN_RESOURCES)[number][],
  ): boolean => {
    if (!hasHeldShutdownResource(shutdownPhases.barrier, dependentResources, drainReport)) {
      return false;
    }
    app.log.warn(
      {
        resource: resourceLabel,
        remaining: drainReport?.remaining ?? shutdownPhases.barrier.activeCount(),
        pending: drainReport?.pending ?? shutdownPhases.barrier.snapshotPending(),
      },
      'pier.shutdown.skip_dispose_held_resource',
    );
    return true;
  };

  shutdownPhases.register(
    'beforeTransport',
    'broadcast-maintenance-sse',
    async () => {
      if (maintenanceListeners.size === 0) return;
      let notice: ReturnType<typeof localNotice>;
      try {
        notice = localNotice(journal.directory);
      } catch (error) {
        app.log.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'pier.shutdown.maintenance_notice_read_failed',
        );
        return;
      }
      if (!notice) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...maintenanceListeners].map((send) => send(notice))),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, MAINTENANCE_SSE_FLUSH_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    8,
  );

  shutdownPhases.register(
    'beforeTransport',
    'stop-streams-and-abort',
    () => {
      observer.beginShutdown();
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
      unsubscribeWebSessionRevoked?.();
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
    'drain-active-leases',
    async () => {
      await drainActiveLeases();
    },
    5,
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
    'native-observer',
    async () => {
      await observer.close();
    },
    15,
  );

  shutdownPhases.register(
    'afterTransport',
    'session-search',
    async () => {
      await sessionSearch.close();
    },
    18,
  );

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
    'dispose-plugins',
    async () => {
      if (shouldSkipDisposeForHeldResources('plugin', RUNTIME_DEPENDENT_SHUTDOWN_RESOURCES)) {
        return;
      }
      await registry.close(app);
    },
    25,
  );

  if (onAfterDrain) {
    shutdownPhases.register(
      'afterTransport',
      'on-after-drain',
      async () => {
        await onAfterDrain();
      },
      30,
    );
  }

  shutdownPhases.register(
    'afterTransport',
    'detach-runtime-broker',
    async () => {
      if (shouldSkipDisposeForHeldResources('broker', RUNTIME_DEPENDENT_SHUTDOWN_RESOURCES)) {
        return;
      }
      await detachBrokerOnce();
    },
    35,
  );

  shutdownPhases.register(
    'afterTransport',
    'service',
    async () => {
      if (shouldSkipDisposeForHeldResources('service', RUNTIME_DEPENDENT_SHUTDOWN_RESOURCES)) {
        return;
      }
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
    'routing-service',
    async () => {
      if (
        shouldSkipDisposeForHeldResources('routing-service', STORAGE_DEPENDENT_SHUTDOWN_RESOURCES)
      ) {
        return;
      }
      await routingService.close();
    },
    55,
  );

  shutdownPhases.register(
    'afterTransport',
    'session-summary-projector',
    () => {
      if (
        shouldSkipDisposeForHeldResources(
          'session-summary-projector',
          STORAGE_DEPENDENT_SHUTDOWN_RESOURCES,
        )
      ) {
        return;
      }
      sessionSummaryProjector.close();
    },
    58,
  );

  shutdownPhases.register(
    'afterTransport',
    'provider-store',
    async () => {
      providerStore.setDaemonOriginProvider(undefined);
      if (
        shouldSkipDisposeForHeldResources('provider-store', STORAGE_DEPENDENT_SHUTDOWN_RESOURCES)
      ) {
        return;
      }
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
        if (
          shouldSkipDisposeForHeldResources('quota-store', STORAGE_DEPENDENT_SHUTDOWN_RESOURCES)
        ) {
          return;
        }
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
        if (
          shouldSkipDisposeForHeldResources(
            'quota-exhaustions',
            STORAGE_DEPENDENT_SHUTDOWN_RESOURCES,
          )
        ) {
          return;
        }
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
      unsubscribeBrokerReconnected?.();
      for (const unsubscribe of nativeDiagnostics) unsubscribe();
    },
    80,
  );

  shutdownPhases.register(
    'afterTransport',
    'event-bus-and-events',
    async () => {
      if (shouldSkipDisposeForHeldResources('events', STORAGE_DEPENDENT_SHUTDOWN_RESOURCES)) {
        return;
      }
      if (ownsEventBus) await eventBus.close();
      if (ownsSessionGroupStorage) await sessionGroupStorage.close();
      if (ownsEvents) await events.close();
    },
    90,
  );

  shutdownPhases.register(
    'afterTransport',
    'storage',
    async () => {
      if (shouldSkipDisposeForHeldResources('storage', STORAGE_DEPENDENT_SHUTDOWN_RESOURCES)) {
        return;
      }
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
  let closePromise: Promise<void> | undefined;
  app.close = ((...args: Parameters<typeof rawClose>) => {
    shutdownPhases.runBegin();
    if (!closePromise) {
      closePromise = (async () => {
        await shutdownPhases.runBeforeTransport();
        await drainActiveLeases();
        await rawClose(...args);
      })();
    }
    return closePromise;
  }) as typeof app.close;

  app.addHook('preClose', async () => {
    await shutdownPhases.runBeforeTransport();
  });
  app.addHook('onClose', async () => {
    await shutdownPhases.runAfterTransport();
  });
}
