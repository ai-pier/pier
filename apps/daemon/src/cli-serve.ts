import { readFileSync } from 'node:fs';
import type { SessionMcpProvider } from '@ai-pier/core';
import type { PierPlugin } from '@ai-pier/core/plugin';
import { pierMcpServers } from '@ai-pier/sdk';
import {
  scheduleStartupAgentSkillSync,
  type StartupSkillSyncHandle,
} from './auto-update-skill-sync.ts';
import { resolveLiveCatalogIssues } from './catalog-live-issues.ts';
import { projectPolicy } from './config.ts';
import { restartBackgroundDaemon } from './daemon-restart.ts';
import { DeviceHub } from './device-hub.ts';
import { DeviceNode, type DeviceNodeOptions } from './device-node.ts';
import { certificatePin } from './device-tls.ts';
import { FederatedService } from './federated-service.ts';
import { createHubPublicPinResolver } from './hub-origin-suggest.ts';
import { createWebhookEventListener, createWebhookHubPolicy } from './hub-webhook-policy.ts';
import { LanTlsManager, type LanTlsLogger } from './lan-tls.ts';
import { platformBrowserApproval } from './local-browser-approval.ts';
import {
  cleanupUnusedPluginInstallDirs,
  type PluginLoadFailure,
  type PluginManagement,
} from './plugins.ts';
import { loadProviderExtensions } from './provider-extensions.ts';
import { ProviderStore } from './provider-store.ts';
import { DeviceQuotaService, type QuotaDiagnosticFields } from './quota-service.ts';
import { QuotaStore } from './quota-store.ts';
import { connectRuntimeBroker, type RuntimeBrokerClient } from './runtime-broker-client.ts';
import { resolveCurrentBrokerExpectedRuntimes } from './runtime-broker-proxy.ts';
import {
  loadRuntimeBindingsResilient,
  resolveRuntimeEntriesResilient,
  runtimeFailuresToIssues,
  type RuntimeLoadFailure,
} from './runtime-load.ts';
import { createRuntimeManagement } from './runtime-management.ts';
import { collectHubRemoteRuntimeIssues } from './runtime-remote-issues.ts';
import { splitRuntimeEntries } from './runtimes.ts';
import { buildServer } from './server.ts';
import {
  hasHeldShutdownResource,
  STORAGE_DEPENDENT_SHUTDOWN_RESOURCES,
} from './server/runtime-helpers.ts';
import { SqliteSessionOwnershipStore } from './session-ownership-store.ts';
import { ShutdownPhases } from './shutdown-phases.ts';
import type { HubDatabaseOptions } from './storage/types.ts';
import { createHubStorage } from './storage/factory.ts';
import { createTailscaleOriginSuggester } from './tailscale.ts';
import { startMcpSchemaCachePruner, type McpSchemaCachePrunerHandle } from './mcp-cache-pruner.ts';
import {
  startUpgradeSnapshotPruner,
  type UpgradeSnapshotPrunerHandle,
} from './upgrade-snapshot.ts';
import { listenForWindowsShutdown } from './windows-shutdown.ts';
import type { DaemonCliConfig } from './cli-program.ts';

export interface RunServeCommandOptions {
  database?: HubDatabaseOptions;
  config: DaemonCliConfig;
  daemonOptions: { stateDir: string; port: number; host: string };
  cliVersion: string;
  entryScript: string;
  webRoot: string;
  plugins: PierPlugin[];
  pluginLoadFailures: PluginLoadFailure[];
  pluginManagement?: PluginManagement;
}

export async function runServeCommand({
  database,
  config,
  daemonOptions,
  cliVersion,
  entryScript,
  webRoot,
  plugins,
  pluginLoadFailures,
  pluginManagement,
}: RunServeCommandOptions): Promise<void> {
  const managedLogFile = process.env.PIER_LOG_FILE?.trim() || undefined;
  delete process.env.PIER_LOG_FILE;
  const storage = createHubStorage({ stateDir: config.state, env: process.env, database });
  await storage.init();
  let ownership: SqliteSessionOwnershipStore | undefined;
  let brokerClient: RuntimeBrokerClient | undefined;
  let lanTls: LanTlsManager | undefined;
  let quotaStore: QuotaStore | undefined;
  let startupSkillSync: StartupSkillSyncHandle | undefined;
  let upgradeSnapshotPruner: UpgradeSnapshotPrunerHandle | undefined;
  let mcpCachePruner: McpSchemaCachePrunerHandle | undefined;
  let app: ReturnType<typeof buildServer> | undefined;
  let appCloseOnce: (() => Promise<void>) | undefined;
  try {
    const journal = storage.journal;
    const devices = storage.devices;
    const providers = new ProviderStore(config.state, process.env);
    await loadProviderExtensions(config.state, process.env, providers);
    let resolvedListenPort = config.port;
    let lanTlsLog: LanTlsLogger | undefined;
    lanTls = new LanTlsManager({
      stateDir: config.state,
      defaultPort: config.port,
      getTargetPort: () => resolvedListenPort,
      log: {
        info: (obj, msg) => lanTlsLog?.info?.(obj, msg),
        warn: (obj, msg) => lanTlsLog?.warn?.(obj, msg),
      },
    });
    const staticPublicPin = config.publicCert
      ? certificatePin(readFileSync(config.publicCert))
      : undefined;
    const hub = new DeviceHub(
      devices,
      createHubPublicPinResolver({
        staticPublicPin,
        publicOrigin: config.publicOrigin,
        lanTls,
      }),
    );
    const servers: SessionMcpProvider['servers'] = (access, scope) =>
      pierMcpServers({
        sessionId: scope?.sessionId,
        requestId: scope?.restrictedPluginId ? undefined : scope?.requestId,
        access,
        command: process.execPath,
        args: [entryScript],
        env: { PIER_PORT: String(config.port), PIER_STATE_DIR: config.state },
      });
    const quotaStoreRef = new QuotaStore(config.state);
    quotaStore = quotaStoreRef;
    const resolvedRuntimes = await resolveRuntimeEntriesResilient(config.state, process.env);
    const { broker, inProcess } = splitRuntimeEntries(resolvedRuntimes.entries);
    let service: FederatedService | undefined;
    let inProcessBindings: readonly import('@ai-pier/core/service').Binding[] = [];
    let staticRuntimeFailures: readonly RuntimeLoadFailure[] = [];
    let liveBrokerRuntimeFailures: readonly RuntimeLoadFailure[] = [];
    const mergedRuntimeFailures = (): RuntimeLoadFailure[] => {
      const merged: RuntimeLoadFailure[] = [];
      const seen = new Set<string>();
      for (const item of [...staticRuntimeFailures, ...liveBrokerRuntimeFailures]) {
        const key = item.id ?? item.module;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
      return merged;
    };
    if (broker.length) {
      brokerClient = await connectRuntimeBroker(entryScript, {
        stateDir: config.state,
        env: process.env,
        journal,
        events: storage.events,
        providers,
        servers,
        resolveExpectedRuntimes: () =>
          resolveCurrentBrokerExpectedRuntimes(config.state, process.env),
        onBindingsChanged: (brokerBindings, brokerFailures) => {
          liveBrokerRuntimeFailures = brokerFailures;
          if (!service) return;
          try {
            service.syncBindings([...inProcessBindings, ...brokerBindings]);
            service.setStartupIssues(runtimeFailuresToIssues(mergedRuntimeFailures()));
          } catch (error) {
            console.error(
              '[pier] 同步运行时绑定失败：',
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      });
      liveBrokerRuntimeFailures = brokerClient.runtimeFailures;
    }
    const loadedInProcess = await loadRuntimeBindingsResilient(
      inProcess,
      config.state,
      process.env,
      (identity) => journal.sessionMcp(identity, servers),
      (identity) => providers.forSource(journal.sessionProviders(identity)),
      (identity, accountIdentity) => quotaStoreRef.scope(identity, accountIdentity),
      (identity, accountIdentity) => quotaStoreRef.peekVerifiedScope(identity, accountIdentity),
    );
    inProcessBindings = loadedInProcess.bindings;
    const runtimeBindings = [...loadedInProcess.bindings];
    if (brokerClient) {
      runtimeBindings.push(...brokerClient.bindings);
      const order = resolvedRuntimes.entries.map(({ identity }) => identity.id);
      runtimeBindings.sort(
        (a, b) => order.indexOf(a.adapter.agent) - order.indexOf(b.adapter.agent),
      );
    }
    staticRuntimeFailures = [...resolvedRuntimes.failures, ...loadedInProcess.failures];
    const runtimeFailures: RuntimeLoadFailure[] = mergedRuntimeFailures();
    for (const failure of runtimeFailures) {
      console.error(
        `[pier] 运行时扩展加载失败（${failure.stage}）${failure.id ? ' ' + failure.id : ''}：${failure.error}\n` +
          `[pier] 修复指引：${failure.hint}`,
      );
    }
    const runtimeIssues = runtimeFailuresToIssues(runtimeFailures);
    if (
      storage.driver !== 'sqlite' &&
      runtimeBindings.some(({ adapter }) => adapter.externalSessionOwnership)
    )
      throw new Error('Session ownership requires the SQLite EventStore storage driver.');
    ownership =
      storage.driver === 'sqlite' ? new SqliteSessionOwnershipStore(config.state) : undefined;
    service = new FederatedService(runtimeBindings, projectPolicy(config.roots), hub, journal, {
      ownership,
      startupIssues: runtimeIssues,
      roots: config.roots,
    });
    let quotaDiagnosticLog: ((fields: QuotaDiagnosticFields) => void) | undefined;
    const quota = new DeviceQuotaService({
      deviceId: devices.id,
      service,
      store: quotaStoreRef,
      providers: providers.quotaReader(),
      diagnostic(fields) {
        if (quotaDiagnosticLog) quotaDiagnosticLog(fields);
        else console.warn('pier.quota.read_failed', JSON.stringify(fields));
      },
    });
    let runtimeLog:
      | ((level: 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void)
      | undefined;
    const runtimeManagement = await createRuntimeManagement({
      state: config.state,
      env: process.env,
      active: () => service.runtimeSources(),
      liveIssues: () => resolveLiveCatalogIssues(service, storage.events),
      remoteIssues: () => collectHubRemoteRuntimeIssues(hub),
      log: (level, msg, fields) => runtimeLog?.(level, msg, fields),
    });
    let nodeLog: DeviceNodeOptions['log'] | undefined;
    const node = new DeviceNode(devices, service, journal, providers, {
      quota,
      log: (level, msg, fields) => nodeLog?.(level, msg, fields),
    });
    const hasPolicyConfig = Boolean(
      config.allowedOrigins.length ||
      config.serviceTokens.length ||
      config.webhooks.authResolveUrl ||
      config.webhooks.enrollAuthUrl ||
      config.webhooks.sessionAclUrl ||
      config.webhooks.resourceAclUrl,
    );
    const policy = hasPolicyConfig
      ? createWebhookHubPolicy({
          allowedOrigins: config.allowedOrigins,
          serviceTokens: config.serviceTokens,
          authResolveUrl: config.webhooks.authResolveUrl,
          enrollAuthUrl: config.webhooks.enrollAuthUrl,
          sessionAclUrl: config.webhooks.sessionAclUrl,
          resourceAclUrl: config.webhooks.resourceAclUrl,
          webhookSecret: config.webhooks.webhookSecret,
          webhookForwardHeaders: config.webhooks.webhookForwardHeaders,
        })
      : undefined;
    const onEvent = createWebhookEventListener({
      eventWebhookUrl: config.webhooks.eventWebhookUrl,
      webhookSecret: config.webhooks.webhookSecret,
    });
    let shuttingDown = false;
    let shutdownLogger: { warn(fields: Record<string, unknown>, msg: string): void } | undefined;
    const shutdownPhases = new ShutdownPhases({
      onError({ phase, name, error }) {
        const message = error instanceof Error ? error.message : String(error);
        if (shutdownLogger) {
          shutdownLogger.warn({ phase, hook: name, error: message }, 'pier.shutdown.hook_failed');
        } else {
          console.warn('pier.shutdown.hook_failed', phase, name, message);
        }
      },
    });
    const builtApp = buildServer({
      quota,
      plugins,
      pluginFailures: pluginLoadFailures,
      pluginManagement,
      runtimeFailures,
      getRuntimeFailures: mergedRuntimeFailures,
      runtimeManagement,
      ...(brokerClient && { runtimeBroker: brokerClient.control() }),
      restartManagedDaemon: async (targetEntryScript) => {
        await restartBackgroundDaemon(targetEntryScript, daemonOptions);
      },
      triggerAutoUpdate: async (plan) => {
        await restartBackgroundDaemon(plan.entryScript, daemonOptions, {
          ...(plan.targetVersion ? { version: plan.targetVersion } : {}),
          ...(plan.pendingExtensions.length > 0 ? { extensions: plan.pendingExtensions } : {}),
        });
      },
      service,
      journal,
      storage,
      providers,
      logLevel: config.logLevel,
      logFile: managedLogFile,
      hub,
      node,
      version: cliVersion,
      isShuttingDown: () => shuttingDown,
      shutdownPhases,
      onPreClose: () => brokerClient?.detachForShutdown(),
      publicOrigin: config.publicOrigin,
      lanTls,
      publicBasePath: config.publicBasePath,
      trustForwardedPrefix: config.trustForwardedPrefix,
      localBrowserApproval: platformBrowserApproval(),
      suggestOrigin: createTailscaleOriginSuggester(config.port),
      ...(policy && { policy }),
      ...(onEvent && { onEvent }),
      webRoot,
    });
    app = builtApp;
    shutdownLogger = builtApp.log;
    lanTlsLog = builtApp.log;
    runtimeLog = (level, msg, fields) => {
      if (fields) builtApp.log[level](fields, msg);
      else builtApp.log[level](msg);
    };
    nodeLog = (level, msg, fields) => {
      if (fields) builtApp.log[level](fields, msg);
      else builtApp.log[level](msg);
    };
    quotaDiagnosticLog = (fields) => builtApp.log.warn(fields, 'pier.quota.read_failed');
    shutdownPhases.register(
      'afterTransport',
      'cli-ownership',
      async () => {
        if (hasHeldShutdownResource(shutdownPhases.barrier, STORAGE_DEPENDENT_SHUTDOWN_RESOURCES)) {
          builtApp.log.warn(
            {
              resource: 'cli-ownership',
              remaining: shutdownPhases.barrier.activeCount(),
              pending: shutdownPhases.barrier.snapshotPending(),
            },
            'pier.shutdown.skip_dispose_held_resource',
          );
          return;
        }
        await ownership?.close();
      },
      110,
    );
    shutdownPhases.register(
      'afterTransport',
      'cli-quota-store',
      () => {
        if (hasHeldShutdownResource(shutdownPhases.barrier, STORAGE_DEPENDENT_SHUTDOWN_RESOURCES)) {
          builtApp.log.warn(
            {
              resource: 'cli-quota-store',
              remaining: shutdownPhases.barrier.activeCount(),
              pending: shutdownPhases.barrier.snapshotPending(),
            },
            'pier.shutdown.skip_dispose_held_resource',
          );
          return;
        }
        quotaStoreRef.close();
      },
      120,
    );
    let control: Awaited<ReturnType<typeof listenForWindowsShutdown>> | undefined;
    let shutdownPromise: Promise<void> | undefined;
    const runUnifiedClose = (reason: string): Promise<void> => {
      if (!shutdownPromise) {
        shuttingDown = true;
        startupSkillSync?.cancel();
        upgradeSnapshotPruner?.cancel();
        mcpCachePruner?.cancel();
        shutdownPhases.runBegin();
        control?.close();
        builtApp.log.info(
          { reason, instanceId: shutdownPhases.instanceId, pid: process.pid, phase: 'draining' },
          'pier.lifecycle.phase',
        );
        shutdownPromise = Promise.resolve(builtApp.close()).then(() => {
          builtApp.log.info(
            { reason, instanceId: shutdownPhases.instanceId, pid: process.pid, phase: 'drained' },
            'pier.lifecycle.phase',
          );
        });
      }
      return shutdownPromise;
    };
    appCloseOnce = () => runUnifiedClose('startup_failed');
    const gracefulShutdown = (signal: NodeJS.Signals | 'shutdown') => {
      if (shuttingDown) return;
      const timeout = setTimeout(() => {
        builtApp.log.error(
          { signal, instanceId: shutdownPhases.instanceId },
          'pier.shutdown.timeout',
        );
        process.exit(1);
      }, 7000);
      const finish = (code: number) => {
        const drain = () =>
          process.stdout.write('', () =>
            process.stderr.write('', () => {
              clearTimeout(timeout);
              process.exit(code);
            }),
          );
        if ('flush' in builtApp.log && typeof builtApp.log.flush === 'function') {
          builtApp.log.flush(drain);
        } else {
          drain();
        }
      };
      builtApp.log.info({ signal, instanceId: shutdownPhases.instanceId }, 'pier.shutdown.start');
      void runUnifiedClose(signal).then(
        () => {
          builtApp.log.info(
            { signal, instanceId: shutdownPhases.instanceId },
            'pier.shutdown.complete',
          );
          finish(0);
        },
        (error) => {
          builtApp.log.error(
            {
              signal,
              instanceId: shutdownPhases.instanceId,
              error: error instanceof Error ? error.message : String(error),
            },
            'pier.shutdown.failed',
          );
          finish(1);
        },
      );
    };
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => gracefulShutdown(signal));
    builtApp.log.info(
      { instanceId: shutdownPhases.instanceId, pid: process.pid, phase: 'starting' },
      'pier.lifecycle.phase',
    );
    await builtApp.listen({ host: config.host, port: config.port });
    const serverAddr = builtApp.server.address();
    if (serverAddr && typeof serverAddr === 'object') {
      resolvedListenPort = serverAddr.port;
    }
    if (!(await devices.joined())) {
      await lanTls.startIfEnabled();
    }
    await node.start();
    if (process.platform === 'win32' && process.send)
      control = await listenForWindowsShutdown(() => gracefulShutdown('shutdown'));
    builtApp.log.info(
      { instanceId: shutdownPhases.instanceId, pid: process.pid, phase: 'serving' },
      'pier.lifecycle.phase',
    );
    process.send?.({
      ...(control && { shutdownKey: control.shutdownKey }),
      type: 'pier.ready',
      version: cliVersion,
      instanceId: shutdownPhases.instanceId,
      pluginIssues: pluginLoadFailures.length,
      canJoin: !(await devices.joined()) && (await devices.list()).length === 0,
    });
    // Non-blocking, zero-write-when-unchanged Agent Skills reconciliation strictly
    // after the daemon is listening and ready (resolves first-hop auto-updates without
    // touching buildServer(), 503 switch windows, or upgrade handoff latency).
    startupSkillSync = scheduleStartupAgentSkillSync({
      stateDir: config.state,
      cliVersion,
      plugins,
      pluginLoadFailureCount: pluginLoadFailures.length,
      env: process.env,
      isShuttingDown: () => shuttingDown,
      log: builtApp.log,
    });
    upgradeSnapshotPruner = startUpgradeSnapshotPruner({
      stateDir: config.state,
      currentVersion: cliVersion,
      isShuttingDown: () => shuttingDown,
      log: builtApp.log,
    });
    mcpCachePruner = startMcpSchemaCachePruner({
      stateDir: config.state,
      runtimeRoots: () => service.runtimeRoots(),
      env: process.env,
      isShuttingDown: () => shuttingDown,
      log: builtApp.log,
    });
    if (!shuttingDown && pluginLoadFailures.length === 0) {
      void cleanupUnusedPluginInstallDirs(config.state, process.env).catch((cleanupError) => {
        builtApp.log.warn(
          { error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) },
          'pier.plugin.cleanup_unused_install_dirs_failed',
        );
      });
    }
    builtApp.log.info(
      { storage: storage.driver },
      '用 open 命令打开会话列表，用 doctor 命令查看来源状态',
    );
    if (runtimeBindings.length === 0) {
      builtApp.log.info(
        '尚未启用本机运行时扩展；如需接管本机会话，可执行: pier runtime add codex claude agy-app',
      );
    }
  } catch (error) {
    if (app && appCloseOnce) {
      try {
        await appCloseOnce();
      } catch (closeError) {
        console.error(
          '[pier] 启动失败收尾关闭异常：',
          closeError instanceof Error ? closeError.message : String(closeError),
        );
      }
    } else {
      try {
        startupSkillSync?.cancel();
        upgradeSnapshotPruner?.cancel();
        mcpCachePruner?.cancel();
        if (lanTls) {
          await lanTls.close().catch((closeErr: unknown) => {
            console.error(
              '[pier] 启动失败关闭 LAN TLS 异常：',
              closeErr instanceof Error ? closeErr.message : String(closeErr),
            );
          });
        }
        await brokerClient?.detachForShutdown();
        await ownership?.close();
        quotaStore?.close();
      } finally {
        await storage.close().catch((closeErr: unknown) => {
          console.error(
            '[pier] 启动失败关闭存储异常：',
            closeErr instanceof Error ? closeErr.message : String(closeErr),
          );
        });
      }
    }
    throw error;
  }
}
