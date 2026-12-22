import { QuotaStore } from './quota-store.ts';
import { DeviceQuotaService, type QuotaDiagnosticFields } from './quota-service.ts';
import { readUpgrade } from './upgrade-state.ts';
import {
  ensurePluginDataDir,
  loadPluginHost,
  loadPluginsIsolated,
  type PluginLoadFailure,
  type PluginManagement,
} from './plugins.ts';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { isPierPluginCliError, PierPluginCliError, type PierPlugin } from '@ai-pier/core/plugin';
import { type SessionMcpProvider } from '@ai-pier/core';
import {
  loadRuntimeBindingsResilient,
  resolveRuntimeEntriesResilient,
  runtimeFailuresToIssues,
  type RuntimeLoadFailure,
} from './runtime-load.ts';
import { createRuntimeManagement } from './runtime-management.ts';
import { doctorHasBlockingFailure } from './doctor-health.ts';
import { resolveLiveCatalogIssues } from './catalog-live-issues.ts';
import { splitRuntimeEntries } from './runtimes.ts';
import { connectRuntimeBroker, type RuntimeBrokerClient } from './runtime-broker-client.ts';
import { runtimeBrokerCommand } from './runtime-broker-protocol.ts';
import { runRuntimeBrokerHandoff } from './runtime-broker-server.ts';
import { pierMcpServers, PierClientError } from '@ai-pier/sdk';
import { openLocalPier } from '@ai-pier/sdk/local';
import { buildServer } from './server.ts';
import { ShutdownPhases } from './shutdown-phases.ts';
import { configuration, projectPolicy } from './config.ts';
import { createHubStorage } from './storage/factory.ts';
import { ProviderStore } from './provider-store.ts';
import { loadProviderExtensions } from './provider-extensions.ts';
import { loadCliExtensions } from './cli-extensions.ts';
import { DeviceHub } from './device-hub.ts';
import { DeviceNode } from './device-node.ts';
import { FederatedService } from './federated-service.ts';
import { SqliteSessionOwnershipStore } from './session-ownership-store.ts';
import { certificatePin } from './device-tls.ts';
import { readFileSync, statSync } from 'node:fs';
import { platformBrowserApproval } from './local-browser-approval.ts';
import { listenForWindowsShutdown } from './windows-shutdown.ts';
import { restartCommand, restartBackgroundDaemon, runRestartHandoff } from './daemon-restart.ts';
import { createWebhookEventListener, createWebhookHubPolicy } from './hub-webhook-policy.ts';
import { createTailscaleOriginSuggester } from './tailscale.ts';

import { warnPluginFailures } from './cli-options.ts';
import { registerWorkspaceCommands, reportOfflineMaintenance } from './cli-workspace.ts';
import { registerSessionsCommands } from './cli-sessions.ts';
import { registerProvidersCommands } from './cli-providers.ts';
import { registerSharingCommands } from './cli-sharing.ts';
import { registerPluginsCommands } from './cli-plugins.ts';
import { registerRouteCommands } from './cli-route.ts';
import { registerDoctorReportSubcommand, runDoctorReport } from './cli-doctor-report.ts';
import { registerAutoUpdateCommands } from './cli-auto-update.ts';
function readCliVersion(): string {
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

const cliVersion = readCliVersion();
const program = new Command()
  .name('pier')
  .version(cliVersion, '-v, --version', '输出 Pier CLI 版本号')
  .description('浏览、协同与组织跨设备原生 Agent 会话')
  .addHelpText(
    'after',
    [
      '',
      'Agent Guide (runtime-agnostic):',
      '  Run `pier skill print` for the CLI and installed plugin playbooks.',
      '  Run `pier skill status` to check installed Skill freshness, `pier skill path` for the bundled SKILL.md path, or `pier skill install [--target agents|claude|codex|all]` to install locally.',
    ].join('\n'),
  );
const config = configuration();
const daemonOptions = { stateDir: config.state, port: config.port, host: config.host };
const base = 'http://127.0.0.1:' + config.port;
const client = () => openLocalPier();
const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));

let plugins: PierPlugin[] = [];
let pluginLoadFailures: PluginLoadFailure[] = [];
let pluginManagement: PluginManagement | undefined;

const cli = {
  program,
  config,
  base,
  client,
  output,
  daemonOptions,
  cliVersion,
  get plugins() {
    return plugins;
  },
};
export type CliContext = typeof cli;
program
  .command(restartCommand, { hidden: true })
  .option('--execute')
  .option('--read-plan')
  .action((opts: { execute?: boolean }) =>
    runRestartHandoff(process.argv[1], daemonOptions, !!opts.execute, cliVersion),
  );
program
  .command(runtimeBrokerCommand, { hidden: true })
  .option('--execute')
  .action((opts: { execute?: boolean }) =>
    runRuntimeBrokerHandoff(process.argv[1], { stateDir: config.state }, !!opts.execute),
  );
program
  .command('serve')
  .description('启动本地 HTTP 与 Web 服务')
  .action(async () => {
    const managedLogFile = process.env.PIER_LOG_FILE?.trim() || undefined;
    delete process.env.PIER_LOG_FILE;
    const storage = createHubStorage({ stateDir: config.state, env: process.env });
    await storage.init();
    let ownership: SqliteSessionOwnershipStore | undefined;
    let brokerClient: RuntimeBrokerClient | undefined;
    try {
      const journal = storage.journal;
      const devices = storage.devices;
      const providers = new ProviderStore(config.state, process.env);
      await loadProviderExtensions(config.state, process.env, providers);
      const hub = new DeviceHub(
        devices,
        config.publicCert ? certificatePin(readFileSync(config.publicCert)) : undefined,
      );
      const servers: SessionMcpProvider['servers'] = (access, scope) =>
        pierMcpServers({
          sessionId: scope?.sessionId,
          requestId: scope?.restrictedPluginId ? undefined : scope?.requestId,
          access,
          command: process.execPath,
          args: [process.argv[1]],
          env: { PIER_PORT: String(config.port), PIER_STATE_DIR: config.state },
        });
      const quotaStore = new QuotaStore(config.state);
      const resolvedRuntimes = await resolveRuntimeEntriesResilient(config.state, process.env);
      const { broker, inProcess } = splitRuntimeEntries(resolvedRuntimes.entries);
      if (broker.length) {
        const expectedRuntimes = broker.map((entry) => {
          const info = statSync(entry.module);
          return {
            id: entry.identity.id,
            module: entry.module,
            mtimeMs: info.mtimeMs,
            size: info.size,
            optionsJson: JSON.stringify(entry.options ?? {}),
          };
        });
        brokerClient = await connectRuntimeBroker(process.argv[1], {
          stateDir: config.state,
          env: process.env,
          journal,
          events: storage.events,
          providers,
          servers,
          expectedRuntimes,
        });
      }
      const loadedInProcess = await loadRuntimeBindingsResilient(
        inProcess,
        config.state,
        process.env,
        (identity) => journal.sessionMcp(identity, servers),
        (identity) => providers.forSource(journal.sessionProviders(identity)),
        (identity, accountIdentity) => quotaStore.scope(identity, accountIdentity),
      );
      const runtimeBindings = [...loadedInProcess.bindings];
      if (brokerClient) {
        runtimeBindings.push(...brokerClient.bindings);
        const order = resolvedRuntimes.entries.map(({ identity }) => identity.id);
        runtimeBindings.sort(
          (a, b) => order.indexOf(a.adapter.agent) - order.indexOf(b.adapter.agent),
        );
      }
      const runtimeFailures: RuntimeLoadFailure[] = [
        ...resolvedRuntimes.failures,
        ...loadedInProcess.failures,
      ];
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
      const service = new FederatedService(
        runtimeBindings,
        projectPolicy(config.roots),
        hub,
        journal,
        { ownership, startupIssues: runtimeIssues, roots: config.roots },
      );
      let quotaDiagnosticLog: ((fields: QuotaDiagnosticFields) => void) | undefined;
      const quota = new DeviceQuotaService({
        deviceId: devices.id,
        service,
        store: quotaStore,
        providers: providers.quotaReader(),
        diagnostic(fields) {
          if (quotaDiagnosticLog) quotaDiagnosticLog(fields);
          else console.warn('pier.quota.read_failed', JSON.stringify(fields));
        },
      });
      const runtimeManagement = await createRuntimeManagement({
        state: config.state,
        env: process.env,
        active: () => service.runtimeSources(),
        liveIssues: () => resolveLiveCatalogIssues(service, storage.events),
      });
      const node = new DeviceNode(devices, service, journal, providers, { quota });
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
      const shutdownPhases = new ShutdownPhases();
      const app = buildServer({
        quota,
        plugins,
        pluginFailures: pluginLoadFailures,
        pluginManagement,
        runtimeFailures,
        runtimeManagement,
        restartManagedDaemon: async (entryScript) => {
          await restartBackgroundDaemon(entryScript, daemonOptions);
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
        publicBasePath: config.publicBasePath,
        trustForwardedPrefix: config.trustForwardedPrefix,
        localBrowserApproval: platformBrowserApproval(),
        suggestOrigin: createTailscaleOriginSuggester(config.port),
        ...(policy && { policy }),
        ...(onEvent && { onEvent }),
        webRoot: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
      });
      quotaDiagnosticLog = (fields) => app.log.warn(fields, 'pier.quota.read_failed');
      shutdownPhases.register(
        'afterTransport',
        'cli-ownership',
        async () => {
          await ownership?.close();
        },
        110,
      );
      shutdownPhases.register(
        'afterTransport',
        'cli-quota-store',
        () => {
          quotaStore.close();
        },
        120,
      );
      let control: Awaited<ReturnType<typeof listenForWindowsShutdown>> | undefined;
      const gracefulShutdown = (signal: NodeJS.Signals | 'shutdown') => {
        if (shuttingDown) return;
        shuttingDown = true;
        shutdownPhases.runBegin();
        control?.close();
        const timeout = setTimeout(() => {
          app.log.error({ signal }, 'pier.shutdown.timeout');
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
          if ('flush' in app.log && typeof app.log.flush === 'function') app.log.flush(drain);
          else drain();
        };
        app.log.info({ signal }, 'pier.shutdown.start');
        void app.close().then(
          () => {
            app.log.info({ signal }, 'pier.shutdown.complete');
            finish(0);
          },
          (error) => {
            app.log.error(
              { signal, error: error instanceof Error ? error.message : String(error) },
              'pier.shutdown.failed',
            );
            finish(1);
          },
        );
      };
      for (const signal of ['SIGINT', 'SIGTERM'] as const)
        process.once(signal, () => gracefulShutdown(signal));
      await app.listen({ host: config.host, port: config.port });
      await node.start();
      if (process.platform === 'win32' && process.send)
        control = await listenForWindowsShutdown(() => gracefulShutdown('shutdown'));
      process.send?.({
        ...(control && { shutdownKey: control.shutdownKey }),
        type: 'pier.ready',
        version: cliVersion,
        pluginIssues: pluginLoadFailures.length,
        canJoin: !(await devices.joined()) && (await devices.list()).length === 0,
      });
      app.log.info(
        { storage: storage.driver },
        '用 open 命令打开会话列表，用 doctor 命令查看来源状态',
      );
      if (runtimeBindings.length === 0) {
        app.log.info(
          '尚未启用本机运行时扩展；如需接管本机会话，可执行: pier runtime add codex claude agy-app',
        );
      }
    } catch (error) {
      try {
        await brokerClient?.detachForShutdown();
        await ownership?.close();
      } finally {
        await storage.close().catch(() => {});
      }
      throw error;
    }
  });
registerWorkspaceCommands(cli);
registerSessionsCommands(cli);
registerProvidersCommands(cli);
registerSharingCommands(cli);
registerPluginsCommands(cli);
registerRouteCommands(cli);
registerAutoUpdateCommands({
  program,
  config,
  cliVersion,
  entryScript: process.argv[1],
  client,
  output,
});
const doctorCmd = program
  .command('doctor')
  .enablePositionalOptions()
  .description('检查连接和来源发现，不输出对话内容')
  .option('--report', '输出脱敏排查线索摘要（等价于 `pier doctor report`）')
  .option('--session <id>', '配合 --report 聚焦指定会话元数据与日志')
  .option('--request-id <id>', '配合 --report 精准匹配指定 requestId 相关日志')
  .option('--out <file>', '配合 --report 将脱敏诊断包写出到指定 .json 文件（权限 0600）')
  .option('--json', '配合 --report 以 JSON 格式输出脱敏诊断包')
  .action(
    async (opts: {
      report?: boolean;
      session?: string;
      requestId?: string;
      out?: string;
      json?: boolean;
    }) => {
      if (opts.report) {
        await runDoctorReport(cli, opts);
        return;
      }
      if (await reportOfflineMaintenance(cli)) return;
      const local = client();
      const [workspace, list, runtimes, pluginDiagnostics, runtimeDiagnostics] = await Promise.all([
        local.devices(),
        local.list(),
        local.runtimes(),
        local
          .requestJson<{
            loaded: string[];
            failures: PluginLoadFailure[];
          }>('/api/plugins/diagnostics')
          .catch(() => undefined),
        local
          .requestJson<{ runtimeFailures: RuntimeLoadFailure[] }>('/api/doctor')
          .catch(() => undefined),
      ]);
      const pluginIssues = pluginDiagnostics?.failures ?? [];
      const runtimeFailures = runtimeDiagnostics?.runtimeFailures ?? [];
      output({
        url: base,
        upgrade: readUpgrade(config.state),
        maintenance: workspace.maintenance,
        devices: workspace.devices,
        runtimes,
        projects: config.roots,
        counts: Object.fromEntries(
          runtimes.map(({ id }) => [id, list.sessions.filter((s) => s.agent === id).length]),
        ),
        issues: list.issues,
        pluginIssues,
        runtimeFailures,
        ...(runtimes.length === 0 &&
          runtimeFailures.length === 0 && {
            hint: '尚未配置运行时扩展，可执行: pier runtime add codex claude agy-app（然后重启服务）',
          }),
      });
      if (doctorHasBlockingFailure(list.issues, pluginIssues, runtimeFailures)) {
        process.exitCode = 1;
      }
    },
  );
registerDoctorReportSubcommand(doctorCmd, cli);

function formatPluginCliErrorPayload(err: {
  code: string;
  message?: string;
  exitCode?: number;
  recoverable?: boolean;
  hint?: string;
  details?: unknown;
}) {
  const exitCode =
    typeof err.exitCode === 'number' &&
    Number.isInteger(err.exitCode) &&
    err.exitCode >= 0 &&
    err.exitCode <= 255
      ? err.exitCode
      : 1;
  const basePayload: Record<string, unknown> = {
    code: err.code,
    message: typeof err.message === 'string' ? err.message : err.code,
    exitCode,
    ...(err.recoverable !== undefined && { recoverable: err.recoverable }),
    ...(err.hint !== undefined && { hint: err.hint }),
  };
  if (err.details !== undefined) {
    try {
      const json = JSON.stringify({ ...basePayload, details: err.details });
      return { exitCode, json };
    } catch {
      return { exitCode, json: JSON.stringify(basePayload) };
    }
  }
  return { exitCode, json: JSON.stringify(basePayload) };
}

try {
  const firstArg = process.argv[2];
  const skipPluginInit =
    firstArg === restartCommand ||
    firstArg === runtimeBrokerCommand ||
    firstArg === 'upgrade' ||
    firstArg === 'connect' ||
    firstArg === 'devices' ||
    firstArg === 'doctor' ||
    firstArg === 'route' ||
    firstArg === 'auto-update' ||
    (firstArg === 'mcp' && process.env.PIER_MCP_SESSION_CREDENTIAL !== undefined) ||
    firstArg === 'plugin' ||
    firstArg === 'extension' ||
    firstArg === '-v' ||
    firstArg === '--version';

  if (!skipPluginInit) {
    const context = {
      program,
      client,
      config: Object.freeze({
        port: config.port,
        state: config.state,
        baseUrl: base,
        ...(config.roots && { roots: Object.freeze([...config.roots]) }),
      }),
      output,
      pluginDataDir: (pluginId: string) => ensurePluginDataDir(config.state, pluginId),
    };

    if (firstArg === 'serve') {
      const host = await loadPluginHost(config.state, process.env);
      plugins = host.plugins;
      pluginLoadFailures = host.pluginFailures;
      pluginManagement = host.pluginManagement;
      warnPluginFailures(pluginLoadFailures);
    } else if (firstArg === 'skill' || firstArg === 'mcp') {
      const loaded = await loadPluginsIsolated(config.state, process.env);
      plugins = loaded.plugins;
      warnPluginFailures(loaded.failures);
    } else {
      const isHelpCommand =
        !firstArg || firstArg === '--help' || firstArg === '-h' || firstArg === 'help';
      const loaded = await loadPluginsIsolated(
        config.state,
        process.env,
        isHelpCommand ? {} : { command: firstArg },
      );
      plugins = loaded.plugins;
      const allFailures: PluginLoadFailure[] = [...loaded.failures];
      warnPluginFailures(loaded.failures);

      for (const plugin of plugins) {
        if (!plugin.cli) continue;
        const beforeCommands = new Set(program.commands);
        try {
          await plugin.cli({ ...context, env: process.env, options: {} });
        } catch (error) {
          const mutableCommands = program.commands as Command[];
          for (let idx = mutableCommands.length - 1; idx >= 0; idx--) {
            if (!beforeCommands.has(mutableCommands[idx])) {
              mutableCommands.splice(idx, 1);
            }
          }
          const message =
            `Plugin "${plugin.id}" CLI initialization failed: ` +
            (error instanceof Error ? error.message : String(error));
          const failure: PluginLoadFailure = {
            id: plugin.id,
            module: '',
            commands: loaded.pluginCommands.get(plugin.id),
            error: message,
          };
          allFailures.push(failure);
          console.error(`[pier] Warning: skipping plugin "${plugin.id}": ${message}`);
        }
      }
      await loadCliExtensions(config.state, process.env, context);

      if (firstArg && !isHelpCommand && allFailures.length > 0) {
        const hasRegistered = program.commands.some(
          (cmd) => cmd.name() === firstArg || cmd.aliases().includes(firstArg),
        );
        if (!hasRegistered) {
          const matchedFailure = allFailures.find(
            (item) => item.commands?.includes(firstArg) || item.id === firstArg,
          );
          if (matchedFailure) {
            throw new Error(matchedFailure.error);
          }
        }
      }
    }
  }
  await program.parseAsync();
} catch (err) {
  if (err instanceof PierClientError) {
    console.error(
      JSON.stringify({
        code: err.code,
        message: err.message,
        status: err.status,
        httpRequestId: err.requestId,
      }),
    );
    process.exitCode = 1;
  } else if (err instanceof PierPluginCliError || isPierPluginCliError(err)) {
    const { exitCode, json } = formatPluginCliErrorPayload(err);
    console.error(json);
    process.exitCode = exitCode;
  } else {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
