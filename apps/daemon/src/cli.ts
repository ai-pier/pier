import { pluginCommands } from './plugin-commands.ts';
import {
  addPluginEntries,
  ensurePluginDataDir,
  listPluginEntries,
  loadPluginHost,
  loadPluginsIsolated,
  parseManagedSkillMarker,
  removePluginEntry,
  renderManagedSkillMarkdown,
  resolvePluginSkillBundles,
  validateSkillReferencePath,
  type PluginLoadFailure,
  type PluginManagement,
  type ResolvedPluginSkillBundle,
} from './plugins.ts';
import { execSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { text as readText } from 'node:stream/consumers';
import { randomBytes, randomUUID } from 'node:crypto';
import { Command, InvalidArgumentError, Option } from 'commander';
import { conversationLimits } from '@ai-pier/core/agent-view';
import { isPierPluginCliError, PierPluginCliError, type PierPlugin } from '@ai-pier/core/plugin';
import {
  agentIdPattern,
  nativeProviderId,
  pierMcpAccessModes,
  providerIdPattern,
  providerWireApis,
  sessionMentionModes,
  sessionWaitTargets,
  shareModes,
  type PierMcpAccess,
  type ProviderDefaults,
  type ProviderWireApi,
  type ReplySettings,
  type SessionMention,
  type SessionMentionMode,
  type SessionWaitUntil,
  type ShareMode,
} from '@ai-pier/core';
import open from 'open';
import {
  addRuntimeEntries,
  builtinRuntimeAliases,
  listRuntimeEntries,
  loadRuntimeBindings,
  removeRuntimeEntry,
  resolveRuntimeEntries,
  splitRuntimeEntries,
} from './runtimes.ts';
import {
  connectRuntimeBroker,
  inspectRuntimeBroker,
  stopRuntimeBroker,
  type RuntimeBrokerClient,
} from './runtime-broker-client.ts';
import { runtimeBrokerCommand } from './runtime-broker-protocol.ts';
import { runRuntimeBrokerHandoff } from './runtime-broker-server.ts';
import { PierService } from '@ai-pier/core/service';
import { pierMcpServers, PierClientError } from '@ai-pier/sdk';
import { openLocalPier } from '@ai-pier/sdk/local';
import { buildServer } from './server.ts';
import { configuration, projectPolicy } from './config.ts';
import { createHubStorage } from './storage/factory.ts';
import { ProviderStore } from './provider-store.ts';
import {
  addProviderExtensionEntries,
  listProviderExtensionEntries,
  loadProviderExtensions,
  removeProviderExtensionEntry,
} from './provider-extensions.ts';
import {
  addCliExtensionEntry,
  loadCliExtensions,
  readCliExtensionEntries,
  removeCliExtensionEntry,
} from './cli-extensions.ts';
import { DeviceHub } from './device-hub.ts';
import { DeviceNode } from './device-node.ts';
import { FederatedService } from './federated-service.ts';
import { certificatePin } from './device-tls.ts';
import { hubOrigin } from './device-wire.ts';
import { readFileSync } from 'node:fs';
import { launchWorkspace } from './launcher.ts';
import { platformBrowserApproval } from './local-browser-approval.ts';
import {
  ensureBackgroundDaemon,
  isLocalDaemonReachable,
  readLiveDaemonPid,
  stopBackgroundDaemon,
} from './daemon-control.ts';
import { restartBackgroundDaemon, restartCommand, runRestartHandoff } from './daemon-restart.ts';
import { createWebhookEventListener, createWebhookHubPolicy } from './hub-webhook-policy.ts';
import {
  createTailscaleOriginSuggester,
  detectTailscaleServeOrigin,
  disableTailscaleServe,
  enableTailscaleServe,
  inspectTailscale,
} from './tailscale.ts';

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

program
  .command(restartCommand, { hidden: true })
  .option('--execute')
  .action((opts: { execute?: boolean }) =>
    runRestartHandoff(process.argv[1], daemonOptions, !!opts.execute),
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
    const storage = createHubStorage({ stateDir: config.state, env: process.env });
    await storage.init();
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
      const servers = (access: PierMcpAccess) =>
        pierMcpServers({
          access,
          command: process.execPath,
          args: [process.argv[1]],
          env: { PIER_PORT: String(config.port), PIER_STATE_DIR: config.state },
        });
      const entries = await resolveRuntimeEntries(config.state, process.env);
      const { broker, inProcess } = splitRuntimeEntries(entries);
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
      const runtimeBindings = await loadRuntimeBindings(
        inProcess,
        config.state,
        process.env,
        (identity) => journal.sessionMcp(identity, servers),
        (identity) => providers.forSource(journal.sessionProviders(identity)),
      );
      if (brokerClient) {
        runtimeBindings.push(...brokerClient.bindings);
        const order = entries.map(({ identity }) => identity.id);
        runtimeBindings.sort(
          (a, b) => order.indexOf(a.adapter.agent) - order.indexOf(b.adapter.agent),
        );
      }
      const service = new FederatedService(
        runtimeBindings,
        projectPolicy(config.roots),
        hub,
        journal,
      );
      const node = new DeviceNode(devices, service, journal, providers);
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
      const app = buildServer({
        plugins,
        pluginFailures: pluginLoadFailures,
        pluginManagement,
        service,
        journal,
        storage,
        providers,
        logLevel: config.logLevel,
        hub,
        node,
        version: cliVersion,
        isShuttingDown: () => shuttingDown,
        onPreClose: () => brokerClient?.detachForShutdown(),
        publicBasePath: config.publicBasePath,
        trustForwardedPrefix: config.trustForwardedPrefix,
        localBrowserApproval: platformBrowserApproval(),
        suggestOrigin: createTailscaleOriginSuggester(config.port),
        ...(policy && { policy }),
        ...(onEvent && { onEvent }),
        webRoot: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
      });
      const gracefulShutdown = (signal: NodeJS.Signals) => {
        if (shuttingDown) return;
        shuttingDown = true;
        app.log.info({ signal }, 'pier.shutdown.start');
        void app.close().then(
          () => {
            app.log.info({ signal }, 'pier.shutdown.complete');
          },
          (error) => {
            app.log.error(
              { signal, error: error instanceof Error ? error.message : String(error) },
              'pier.shutdown.failed',
            );
            process.exitCode = 1;
          },
        );
      };
      for (const signal of ['SIGINT', 'SIGTERM'] as const)
        process.once(signal, () => gracefulShutdown(signal));
      await app.listen({ host: config.host, port: config.port });
      await node.start();
      process.send?.({
        type: 'pier.ready',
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
      await brokerClient?.detachForShutdown();
      await storage.close().catch(() => {});
      throw error;
    }
  });
program
  .command('start')
  .description('启动工作区，首次可粘贴设备配对链接')
  .option('--no-open', '启动后不打开浏览器')
  .action(async (opts) =>
    launchWorkspace(process.argv[1], opts.open ? () => openWorkspace({}) : undefined),
  );
function resolveAuthToken(opts: { token?: string; authCommand?: string }): string {
  const direct = opts.token?.trim() || process.env.PIER_ENROLL_TOKEN?.trim() || '';
  if (direct) return direct;
  if (opts.authCommand) {
    return execSync(opts.authCommand, {
      encoding: 'utf8',
      stdio: ['inherit', 'pipe', 'inherit'],
    }).trim();
  }
  return '';
}

program
  .command('connect')
  .description('一键后台启动本机 Pier 守护进程并接入汇总中心（不占用当前终端）')
  .option('--hub <origin>', '汇总中心地址（https://... 或本机地址）；省略时仅启动独立后台服务')
  .option('--pair <code>', '使用网页/接口签发的一次性短配对码入网（无浏览器开发机推荐）')
  .option('--invitation <link>', '使用完整的 pier://pair 配对链接入网')
  .option('--token <token>', '使用宿主登录/服务 Bearer Token 直接入网（或设置 PIER_ENROLL_TOKEN）')
  .option('--auth-command <cmd>', '执行命令并读取标准输出作为直接入网 Bearer Token')
  .option('--pin <pin>', '可选 HTTPS 证书 SHA-256 指纹')
  .option('--name <name>', '可选设备显示名称')
  .option('--wait-online <seconds>', '等待 WSS 连接就绪的最长秒数（默认 10）', countOption(60))
  .option('--restart', '重启本机后台守护进程以加载新扩展（保留既有配对状态）', false)
  .action(
    async (opts: {
      hub?: string;
      pair?: string;
      invitation?: string;
      token?: string;
      authCommand?: string;
      pin?: string;
      name?: string;
      waitOnline?: number;
      restart?: boolean;
    }) => {
      const daemon = opts.restart
        ? await restartBackgroundDaemon(process.argv[1], daemonOptions)
        : await ensureBackgroundDaemon(process.argv[1], daemonOptions);
      const local = client();
      let enrollment: object | undefined;
      if (opts.invitation) {
        enrollment = await local.registerDevice(opts.invitation.trim());
      } else if (opts.hub && opts.pair) {
        enrollment = await local.pairDeviceWithCode({
          origin: opts.hub,
          code: opts.pair.trim(),
          ...(opts.pin && { pin: opts.pin }),
          ...(opts.name && { name: opts.name }),
        });
      } else if (opts.hub) {
        const authToken = resolveAuthToken(opts);
        if (!authToken) {
          throw new InvalidArgumentError(
            '连接 --hub 时请提供 --pair <code>、--token、--auth-command 或 PIER_ENROLL_TOKEN。',
          );
        }
        enrollment = await local.enrollDevice({
          origin: opts.hub,
          authToken,
          ...(opts.pin && { pin: opts.pin }),
          ...(opts.name && { name: opts.name }),
        });
      }
      let workspace = await local.devices();
      if (enrollment || workspace.role === 'node') {
        const deadline = Date.now() + (opts.waitOnline ?? 10) * 1000;
        while (
          Date.now() < deadline &&
          workspace.hub?.connection !== 'connected' &&
          workspace.hub?.connection !== 'revoked'
        ) {
          await delay(150);
          workspace = await local.devices();
        }
      }
      output({
        daemon: { running: true, ...daemon },
        ...(enrollment && { enrollment }),
        workspace,
      });
    },
  );
program
  .command('status')
  .description('查看本机 Pier 守护进程、设备连接、运行时与会话状态')
  .action(async () => {
    const pid = readLiveDaemonPid(config.state);
    const reachable = await isLocalDaemonReachable(config.port);
    if (!reachable) {
      output({
        running: false,
        version: cliVersion,
        ...(pid && { pid }),
        port: config.port,
        stateDir: config.state,
      });
      return;
    }
    const local = client();
    const [workspace, runtimes, list, tailscaleOrigin, pluginDiagnostics] = await Promise.all([
      local.devices(),
      local.runtimes(),
      local.list(),
      detectTailscaleServeOrigin(config.port, { timeoutMs: 1200 }).catch(() => undefined),
      local
        .requestJson<{
          loaded: string[];
          failures: PluginLoadFailure[];
        }>('/api/plugins/diagnostics')
        .catch(() => undefined),
    ]);
    const pluginIssues = pluginDiagnostics?.failures ?? [];
    output({
      running: true,
      version: cliVersion,
      ...(pid && { pid }),
      port: config.port,
      stateDir: config.state,
      role: workspace.role,
      deviceId: workspace.id,
      deviceName: workspace.name,
      ...(tailscaleOrigin && { tailscaleOrigin }),
      ...(workspace.hub && { hub: workspace.hub }),
      devices: workspace.devices,
      runtimes: runtimes.map((r) => ({ id: r.id, label: r.label })),
      sessionCount: list.sessions.length,
      issues: list.issues,
      ...(pluginIssues.length > 0 && { pluginIssues }),
    });
  });
program
  .command('disconnect')
  .description('解除本机与汇总中心的连接（可选同时停止后台守护进程）')
  .option('--stop', '同时停止本机后台 Pier 守护进程')
  .option('--stop-runtimes', '强制停止本机托管运行时，包括活跃会话', false)
  .action(async (opts: { stop?: boolean; stopRuntimes?: boolean }) => {
    let left = false;
    const disconnect = async () => {
      if (await isLocalDaemonReachable(config.port)) {
        const workspace = await client().devices();
        if (workspace.role === 'node') {
          await client().leaveDevice({ force: true });
          left = true;
        }
      }
    };
    const stopped = opts.stop ? await stopBackgroundDaemon(config.state, disconnect) : undefined;
    if (!opts.stop) await disconnect();
    const runtimes = opts.stopRuntimes
      ? await stopRuntimeBroker(config.state, { force: true })
      : undefined;
    output({
      ok: true,
      disconnected: left,
      ...(stopped && { daemonStopped: stopped.stopped, pid: stopped.pid }),
      ...(runtimes && { runtimesStopped: runtimes.stopped }),
    });
  });
program
  .command('pair-code')
  .description(
    '生成一次性短配对码及一键接入命令（省略 --origin 时自动探测本机 Tailscale HTTPS 入口）',
  )
  .option('--origin <url>', '汇总中心访问地址，用于自动拼接 pier connect 命令')
  .action(async (opts: { origin?: string }) => {
    const origin =
      opts.origin ??
      (await detectTailscaleServeOrigin(config.port, { timeoutMs: 1500 }).catch(() => undefined));
    output(await client().createDevicePairCode({ origin }));
  });
const exposeCommand = program
  .command('expose')
  .description('零服务器远程暴露本机 Pier 汇总中心（支持 Tailscale Serve 私有 HTTPS）');
exposeCommand
  .command('tailscale')
  .description('通过 Tailscale Serve 将本机 Pier 暴露为私有 HTTPS 入口（零服务器、免自签证书）')
  .option(
    '--https-port <port>',
    'Tailscale HTTPS 监听端口（默认 443，如 8443）',
    countOption(65535),
  )
  .option('--force', '若目标 HTTPS 端口已指向其他本地服务，允许覆盖')
  .option('--no-start', '不自动启动本机后台 Pier 守护进程')
  .option('--no-pair-code', '不自动签发一次性短配对码')
  .action(
    async (opts: { httpsPort?: number; force?: boolean; start?: boolean; pairCode?: boolean }) => {
      const daemon =
        opts.start !== false
          ? await ensureBackgroundDaemon(process.argv[1], daemonOptions)
          : undefined;
      const exposed = await enableTailscaleServe(config.port, {
        httpsPort: opts.httpsPort,
        force: opts.force,
      });
      let pair: Awaited<ReturnType<ReturnType<typeof client>['createDevicePairCode']>> | undefined;
      if (opts.pairCode !== false && (await isLocalDaemonReachable(config.port))) {
        const local = client();
        const workspace = await local.devices();
        if (workspace.role === 'hub') {
          pair = await local.createDevicePairCode({ origin: exposed.origin });
        }
      }
      output({
        ...exposed,
        ...(daemon && { daemon: { running: true, ...daemon } }),
        ...(pair && {
          pairCode: pair.code,
          expiresIn: pair.expiresIn,
          connectCommand: pair.command,
        }),
      });
    },
  );
exposeCommand
  .command('status')
  .description('查看本机 Tailscale 与远程 HTTPS 暴露状态')
  .action(async () => output(await inspectTailscale(config.port)));
exposeCommand
  .command('off')
  .description('关闭本机 Pier 对应的 Tailscale Serve HTTPS 暴露')
  .option(
    '--https-port <port>',
    '指定要关闭的 HTTPS 端口（省略时自动匹配当前 Pier 端口）',
    countOption(65535),
  )
  .action(async (opts: { httpsPort?: number }) =>
    output(await disableTailscaleServe(config.port, { httpsPort: opts.httpsPort })),
  );
program
  .command('join')
  .description('通过配对链接（stdin）、短配对码（--pair）或登录凭证（--hub）将本设备加入汇总中心')
  .option('--hub <origin>', '直接入网模式：汇总中心地址（https://... 或本机地址）')
  .option('--pair <code>', '使用一次性短配对码入网（与 --hub 配合使用）')
  .option(
    '--token <token>',
    '直接登录入网模式：宿主登录/服务 Bearer Token（也可通过 PIER_ENROLL_TOKEN 传入）',
  )
  .option('--auth-command <cmd>', '直接登录入网模式：执行该命令并取标准输出作为 Bearer Token')
  .option('--pin <pin>', '直接入网模式：可选 HTTPS 证书 SHA-256 指纹')
  .option('--name <name>', '直接入网模式：可选设备显示名称')
  .action(
    async (opts: {
      hub?: string;
      pair?: string;
      token?: string;
      authCommand?: string;
      pin?: string;
      name?: string;
    }) => {
      if (opts.hub && opts.pair) {
        output(
          await client().pairDeviceWithCode({
            origin: opts.hub,
            code: opts.pair.trim(),
            ...(opts.pin && { pin: opts.pin }),
            ...(opts.name && { name: opts.name }),
          }),
        );
        return;
      }
      if (opts.hub) {
        const authToken = resolveAuthToken(opts);
        if (!authToken) {
          throw new InvalidArgumentError(
            '使用 --hub 入网时必须提供 --pair、--token、--auth-command 或 PIER_ENROLL_TOKEN。',
          );
        }
        output(
          await client().enrollDevice({
            origin: opts.hub,
            authToken,
            ...(opts.pin && { pin: opts.pin }),
            ...(opts.name && { name: opts.name }),
          }),
        );
        return;
      }
      const invitation = (await readText(process.stdin)).trim();
      output(await client().registerDevice(invitation));
    },
  );
program
  .command('devices')
  .description('列出工作区设备与连接状态')
  .action(async () => output(await client().devices()));
program
  .command('revoke-device <deviceId>')
  .description('从汇总中心移除一个配对设备')
  .action(async (id) => output(await client().revokeDevice(id)));
program
  .command('leave-device')
  .description('清除本机已被中心撤销的配对')
  .action(async () => output(await client().leaveDevice()));
program
  .command('invite-device')
  .description('创建一次性设备配对链接（省略 --origin 时自动探测本机 Tailscale HTTPS 入口）')
  .option('--origin <https-url>', '其他设备可访问的工作区 HTTPS 地址')
  .action(async (opts: { origin?: string }) => {
    const origin =
      opts.origin ??
      (await detectTailscaleServeOrigin(config.port, { timeoutMs: 1500 }).catch(() => undefined));
    if (!origin) {
      throw new InvalidArgumentError(
        '请通过 --origin <https-url> 指定其他设备可访问的 HTTPS 地址，或先运行 pier expose tailscale。',
      );
    }
    output(await client().deviceInvitation(origin));
  });
program
  .command('password')
  .description('显示本机自动生成的工作区密码')
  .action(async () => {
    const storage = createHubStorage({ stateDir: config.state, env: process.env });
    await storage.init();
    try {
      const password = await storage.journal.generatedPassword();
      if (!password) throw new Error('此工作区使用已有自定义密码。也可用 pier open 获取授权链接。');
      console.log(password);
    } finally {
      await storage.close();
    }
  });
program
  .command('open')
  .description('用一次性授权链接打开 Web 工作区')
  .option('--origin <url>', '工作区的 HTTPS 访问地址，默认本机环回地址')
  .option('--tailscale', '使用本机已开启的 Tailscale HTTPS 入口生成一次性授权链接')
  .option('--local', '打开本机节点运维页，即使已接入汇总中心')
  .option('--print', '输出 10 分钟内有效的一次性授权链接')
  .action(openWorkspace);
async function openWorkspace(opts: {
  origin?: string;
  tailscale?: boolean;
  local?: boolean;
  print?: boolean;
}) {
  const storage = createHubStorage({ stateDir: config.state, env: process.env });
  await storage.init();
  let targetUrl: string;
  let redirectedToHub = false;
  let isLoopback = false;
  try {
    const joined = await storage.devices.joined();
    if (joined && !opts.origin && !opts.tailscale && !opts.local) {
      targetUrl = hubOrigin(joined.origin);
      redirectedToHub = true;
    } else {
      let targetOrigin = opts.origin;
      if (!targetOrigin && opts.tailscale) {
        targetOrigin = await detectTailscaleServeOrigin(config.port, { timeoutMs: 1500 });
        if (!targetOrigin) {
          throw new InvalidArgumentError(
            '未检测到本机 Tailscale HTTPS 入口，请先运行 pier expose tailscale。',
          );
        }
      }
      const url = new URL(targetOrigin ?? base);
      if (url.href !== url.origin + '/' || (url.protocol !== 'https:' && url.origin !== base)) {
        throw new InvalidArgumentError('请使用工作区的 HTTPS 地址，或默认的本机环回地址。');
      }
      // Force a page navigation even if the browser is showing the pre-authorization screen.
      url.searchParams.set('open', '1');
      if (opts.local && joined) {
        url.searchParams.set('local', '1');
      }
      url.hash = new URLSearchParams({
        invite: await storage.journal.issueAccessLink(),
      }).toString();
      targetUrl = url.href;
      isLoopback = !targetOrigin && !opts.tailscale && url.origin === base;
    }
  } finally {
    await storage.close();
  }
  if (opts.print) {
    console.log(targetUrl);
    if (redirectedToHub) {
      console.error('当前设备为采集节点，已直接指向主汇总中心（如需节点本机运维页请加 --local）');
    } else {
      const isSshSession = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
      if (isLoopback && isSshSession) {
        console.error(
          `提示：检测到 SSH 远程会话，在本地浏览器打开前请先将 ${config.port} 端口转发到本地（ssh -N -L ${config.port}:127.0.0.1:${config.port} <user>@<host>）或开启 IDE 端口转发；也可改用 pier expose tailscale + pier open --tailscale --print。`,
        );
      }
    }
  } else {
    if (redirectedToHub) {
      console.error('当前设备为采集节点，已直接指向主汇总中心（如需节点本机运维页请加 --local）');
    }
    await open(targetUrl);
  }
}
function countOption(maximum: number) {
  return (text: string) => {
    if (!/^[1-9]\d*$/.test(text) || Number(text) > maximum)
      throw new InvalidArgumentError('请指定 1 到 ' + maximum + ' 的整数');
    return Number(text);
  };
}

program
  .command('find [query]')
  .description('从授权目录中按标题、项目或完整会话 ID 查找，默认列出最近 10 条')
  .addOption(
    new Option('--agent <agent>', '限定原生来源').argParser((id) => {
      if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
      return id;
    }),
  )
  .option('--limit <n>', '最多返回的匹配条数', countOption(conversationLimits.maxMatches))
  .option('--workspace', '检索配对工作区中的所有设备')
  .option('--device <id>', '限定工作区设备 ID')
  .option('--cursor <cursor>', '继续查看上次工作区检索的下一页')
  .option('--if-revision <revision>', '复核同一页检索，未变化时仅返回版本')
  .action(async (query, { workspace, device, cursor, ifRevision, ...options }) =>
    output(
      workspace || device || cursor || ifRevision
        ? await client().findWorkspaceSessions(query, {
            ...options,
            deviceId: device,
            cursor,
            ifRevision,
          })
        : await client().find(query, options),
    ),
  );
program
  .command('workspace-devices')
  .description('查看配对工作区的设备、在线状态和已发布会话数')
  .option('--if-revision <revision>', '复核上次读取，未变化时仅返回版本')
  .action(async ({ ifRevision }) => output(await client().workspaceDevices({ ifRevision })));
program
  .command('read <session>')
  .description('读取最近几段对话、工具摘要与当前可发送状态，默认 2 段')
  .option('--turns <n>', '读取最近 1 至 10 段', countOption(conversationLimits.maxTurns))
  .option('--workspace', '通过配对中心读取工作区检索返回的完整会话 ID')
  .option('--if-revision <revision>', '复核上次读取，未变化时仅返回版本')
  .action(async (id, { workspace, ...options }) =>
    output(
      workspace
        ? await client().readWorkspaceConversation(id, options)
        : await client().readConversation(id, options),
    ),
  );
program
  .command('mcp')
  .description('通过标准输入与输出为 Agent 提供工作区会话工具')
  .addOption(
    new Option('--access <mode>', '会话工具的访问模式')
      .choices([...pierMcpAccessModes])
      .default('read-write'),
  )
  .addOption(new Option('--restricted').hideHelp())
  .action(async ({ access, restricted }: { access: PierMcpAccess; restricted?: boolean }) => {
    if (restricted && !process.env.PIER_MCP_SESSION_CREDENTIAL)
      throw new Error('Missing restricted MCP session credential');
    const { serveAgentMcp } = await import('./agent-mcp.ts');
    await serveAgentMcp(base, client, access);
  });
program
  .command('list')
  .description('输出授权范围内的会话目录')
  .action(async () => output(await client().list()));
program
  .command('show <session>')
  .description('读取指定原会话、历史和当前能力')
  .action(async (id) => output(await client().read(id)));
program
  .command('rename <session> [title]')
  .description('重命名会话显示标题，或使用 --reset 恢复运行时原始标题')
  .option('--reset', '清除自定义标题并恢复运行时原始标题')
  .action(async (id: string, title: string | undefined, opts: { reset?: boolean }) => {
    if (opts.reset && title !== undefined) {
      throw new InvalidArgumentError('不能同时传入 <title> 与 --reset');
    }
    if (!opts.reset && title === undefined) {
      throw new InvalidArgumentError('请传入新的会话标题，或使用 --reset 恢复默认标题');
    }
    output(await client().renameSession(id, opts.reset ? null : (title ?? null)));
  });
function parseHeaderPairs(pairs: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const idx = pair.indexOf(':');
    if (idx <= 0) throw new InvalidArgumentError('请求头格式应为 Name:Value');
    out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return out;
}
function parseJsonOptions(raw?: string): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidArgumentError('--options 必须是有效的 JSON 对象');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidArgumentError('--options 必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}
function parseMentionOption(value: string, prev: SessionMention[]): SessionMention[] {
  const trimmed = value.trim();
  if (!trimmed) throw new InvalidArgumentError('提及会话 ID 不能为空');
  const match = /:([a-z]+)$/.exec(trimmed);
  if (match && (sessionMentionModes as readonly string[]).includes(match[1])) {
    const id = trimmed.slice(0, match.index).trim();
    if (!id) throw new InvalidArgumentError('提及会话 ID 不能为空');
    return [...prev, { sessionId: id, mode: match[1] as SessionMentionMode }];
  }
  return [...prev, { sessionId: trimmed, mode: 'auto' }];
}

program
  .command('create')
  .description('新建原生或代理通道 Agent 会话（支持本机及跨设备）')
  .requiredOption('--agent <agent>', '目标运行时 ID（如 codex、claude）', (id) => {
    if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
    return id;
  })
  .option('--cwd <dir>', '工作目录绝对路径（默认当前目录）')
  .option('--device <deviceId>', '可选：在指定配对工作区设备上新建协作会话')
  .option('--provider <id>', '模型通道 ID（native 或自定义/扩展网关 ID）')
  .option('--model <model>', '可选模型名称')
  .option('--effort <effort>', '可选思考深度')
  .option('--permission-mode <mode>', '可选权限模式')
  .addOption(new Option('--mcp <mode>', '接入 Pier MCP 访问模式').choices([...pierMcpAccessModes]))
  .option(
    '--mention <sessionId[:mode]>',
    '提及关联会话（可重复，支持 :auto / :reference / :summary）',
    parseMentionOption,
    [] as SessionMention[],
  )
  .option('--text <text>', '首条消息文本（省略时从标准输入读取）')
  .option('--stdin', '强制从标准输入读取首条消息')
  .option('--request-id <uuid>', '调用者生成的幂等操作标识')
  .action(
    async (options: {
      agent: string;
      cwd?: string;
      device?: string;
      provider?: string;
      model?: string;
      effort?: string;
      permissionMode?: string;
      mcp?: PierMcpAccess;
      mention: SessionMention[];
      text?: string;
      stdin?: boolean;
      requestId?: string;
    }) => {
      if (options.provider && !providerIdPattern.test(options.provider))
        throw new InvalidArgumentError('无效的通道 ID');
      const requestId = options.requestId ?? randomUUID();
      const cwd = options.cwd ?? process.cwd();
      const text =
        options.stdin || options.text === undefined ? await readText(process.stdin) : options.text;
      const settings: ReplySettings | undefined =
        options.provider || options.model || options.effort || options.permissionMode
          ? {
              ...(options.provider && { provider: options.provider }),
              ...(options.model && { model: options.model }),
              ...(options.effort && { effort: options.effort }),
              ...(options.permissionMode && { permissionMode: options.permissionMode }),
            }
          : undefined;
      console.error('operationId=' + requestId);
      if (options.device) {
        output(
          await client().createWorkspaceSession({
            deviceId: options.device,
            agent: options.agent,
            cwd,
            text,
            requestId,
            pierMcp: options.mcp ?? 'read-write',
            ...(settings && { settings }),
            ...(options.mention.length && { mentions: options.mention }),
          }),
        );
        return;
      }
      output(
        await client().create(options.agent, cwd, text, requestId, {
          ...(settings && { settings }),
          ...(options.mention.length && { mentions: options.mention }),
          ...(options.mcp && { pierMcp: options.mcp }),
        }),
      );
    },
  );
program
  .command('send <session>')
  .option('--as-agent', '主控通知，不触发人工接管')
  .description('向指定原会话发送追问（支持 --text 或标准输入）')
  .option('--text <text>', '追问文本（省略时从标准输入读取）')
  .option('--model <model>', '可选本轮模型名称')
  .option('--effort <effort>', '可选本轮思考深度')
  .option('--permission-mode <mode>', '可选本轮权限模式')
  .option(
    '--mention <sessionId[:mode]>',
    '提及关联会话（可重复，支持 :auto / :reference / :summary）',
    parseMentionOption,
    [] as SessionMention[],
  )
  .option('--request-id <uuid>', '调用者生成的幂等操作标识')
  .action(
    async (
      id: string,
      options: {
        text?: string;
        model?: string;
        effort?: string;
        permissionMode?: string;
        asAgent?: boolean;
        mention: SessionMention[];
        requestId?: string;
      },
    ) => {
      const requestId = options.requestId ?? randomUUID();
      const text = options.text !== undefined ? options.text : await readText(process.stdin);
      const settings: ReplySettings | undefined =
        options.model || options.effort || options.permissionMode
          ? {
              ...(options.model && { model: options.model }),
              ...(options.effort && { effort: options.effort }),
              ...(options.permissionMode && { permissionMode: options.permissionMode }),
            }
          : undefined;
      console.error('operationId=' + requestId);
      output(
        await client().send(id, text, requestId, {
          ...(options.asAgent && { actor: 'agent' }),
          ...(settings && { settings }),
          ...(options.mention.length && { mentions: options.mention }),
        }),
      );
    },
  );
program
  .command('fork <session>')
  .description('从已有会话 Fork 一个新会话（支持切换原生/代理模型通道）')
  .option('--provider <id>', '目标模型通道 ID（如 native 或自定义网关 ID）')
  .option('--model <model>', '可选覆盖目标模型名称')
  .option('--text <text>', '可选在 Fork 后立即发送的首条消息')
  .option('--stdin', '从标准输入读取首条消息')
  .option(
    '--mention <sessionId[:mode]>',
    '提及关联会话（可重复，支持 :auto / :reference / :summary）',
    parseMentionOption,
    [] as SessionMention[],
  )
  .option('--request-id <uuid>', '调用者生成的幂等操作标识')
  .action(
    async (
      id: string,
      options: {
        provider?: string;
        model?: string;
        text?: string;
        stdin?: boolean;
        mention: SessionMention[];
        requestId?: string;
      },
    ) => {
      if (options.provider && !providerIdPattern.test(options.provider))
        throw new InvalidArgumentError('无效的通道 ID');
      const requestId = options.requestId ?? randomUUID();
      const text = options.stdin ? await readText(process.stdin) : options.text;
      const settings: ReplySettings | undefined =
        options.provider || options.model
          ? {
              ...(options.provider && { provider: options.provider }),
              ...(options.model && { model: options.model }),
            }
          : undefined;
      console.error('operationId=' + requestId);
      output(
        await client().fork(id, requestId, {
          ...(text !== undefined && { text }),
          ...(settings && { settings }),
          ...(options.mention.length && { mentions: options.mention }),
        }),
      );
    },
  );
const providerCommand = program.command('provider').description('管理原生与代理 API 网关模型通道');
providerCommand
  .command('list')
  .description('列出已配置的模型通道')
  .addOption(
    new Option('--agent <agent>', '按 Agent 过滤').argParser((id) => {
      if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
      return id;
    }),
  )
  .addOption(new Option('--wire-api <wireApi>', '按协议过滤').choices([...providerWireApis]))
  .action(async (opts: { agent?: string; wireApi?: ProviderWireApi }) =>
    output(await client().providers(opts)),
  );
providerCommand
  .command('add <id>')
  .description('新增或更新一个代理 API 网关通道')
  .requiredOption('--label <label>', '展示名称')
  .addOption(
    new Option('--wire-api <wireApi>', '上游协议类型')
      .choices([...providerWireApis])
      .makeOptionMandatory(),
  )
  .requiredOption('--base-url <url>', '网关 Base URL（http/https）')
  .option('--model <model>', '默认模型名称')
  .option('--models <list>', '候选模型列表，逗号分隔')
  .option('--api-key-env <env>', '从本机环境变量读取 API Key')
  .option('--api-key <key>', '直接写入本机 0600 配置文件的 API Key')
  .option('--verify', '保存前先向上游网关验证连通性、鉴权与 /models')
  .option('--default', '保存后同时设为该协议的默认网关')
  .option(
    '--header <name:value>',
    '非敏感自定义请求头（可重复指定）',
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .action(
    async (
      id: string,
      opts: {
        label: string;
        wireApi: ProviderWireApi;
        baseUrl: string;
        model?: string;
        models?: string;
        apiKeyEnv?: string;
        apiKey?: string;
        verify?: boolean;
        default?: boolean;
        header: string[];
      },
    ) => {
      if (!providerIdPattern.test(id)) throw new InvalidArgumentError('无效的通道 ID');
      const publicHeaders = parseHeaderPairs(opts.header);
      const models = opts.models
        ?.split(',')
        .map((m) => m.trim())
        .filter(Boolean);
      const api = client();
      if (opts.verify) {
        const probe = await api.probeProviderDraft({
          wireApi: opts.wireApi,
          baseUrl: opts.baseUrl,
          ...(Object.keys(publicHeaders).length && { publicHeaders }),
          ...(opts.apiKeyEnv && { apiKeyEnv: opts.apiKeyEnv }),
          ...(opts.apiKey !== undefined && { apiKey: opts.apiKey }),
          existingId: id,
        });
        if (!probe.ok) {
          throw new Error(`网关验证失败：${probe.error ?? '无法连接上游网关'}`);
        }
      }
      const saved = await api.upsertProvider({
        id,
        label: opts.label,
        wireApi: opts.wireApi,
        baseUrl: opts.baseUrl,
        ...(opts.model && { defaultModel: opts.model }),
        ...(models?.length && { models }),
        ...(Object.keys(publicHeaders).length && { publicHeaders }),
        ...(opts.apiKeyEnv && { apiKeyEnv: opts.apiKeyEnv }),
        ...(opts.apiKey !== undefined && { apiKey: opts.apiKey }),
      });
      if (opts.default) {
        await api.setProviderDefault(opts.wireApi, saved.id);
        output({ ...saved, isDefault: true });
        return;
      }
      output(saved);
    },
  );
providerCommand
  .command('default [providerId]')
  .description('查看、设置或清除各协议的默认模型网关（新建会话自动生效）')
  .option('--clear [wireApi]', '清除指定协议（或全部协议）的默认网关，恢复走原生')
  .option('--device <deviceId>', '可选：操作指定配对远程设备')
  .option('--json', '以 JSON 格式输出')
  .action(
    async (
      providerId: string | undefined,
      opts: { clear?: boolean | string; device?: string; json?: boolean },
    ) => {
      const api = client();
      const deviceId = opts.device;
      if (providerId && opts.clear !== undefined) {
        throw new InvalidArgumentError('不能同时指定通道 ID 和 --clear');
      }

      const printDefaults = (
        defaults: ProviderDefaults,
        labelById?: ReadonlyMap<string, string>,
      ) => {
        if (opts.json) {
          output({ defaults });
          return;
        }
        for (const wireApi of providerWireApis) {
          const current = defaults[wireApi];
          if (current) {
            const label = labelById?.get(current);
            console.log(`${wireApi}: ${current}${label ? ` (${label})` : ''}`);
          } else {
            console.log(`${wireApi}: ${nativeProviderId} (原生默认)`);
          }
        }
      };

      if (opts.clear !== undefined) {
        let defaults: ProviderDefaults;
        if (typeof opts.clear === 'string') {
          const wireApi = opts.clear.trim() as ProviderWireApi;
          if (!providerWireApis.includes(wireApi)) {
            throw new InvalidArgumentError(
              `无效的协议类型「${opts.clear}」，可选：${providerWireApis.join(', ')}`,
            );
          }
          ({ defaults } = await api.setProviderDefault(wireApi, null, { deviceId }));
        } else {
          ({ defaults } = await api.providerDefaults({ deviceId }));
          for (const wireApi of providerWireApis) {
            if (defaults[wireApi]) {
              ({ defaults } = await api.setProviderDefault(wireApi, null, { deviceId }));
            }
          }
        }
        printDefaults(defaults);
        return;
      }

      if (providerId) {
        const normalizedId = providerId.trim().toLowerCase();
        if (!providerIdPattern.test(normalizedId)) {
          throw new InvalidArgumentError('无效的通道 ID');
        }
        if (normalizedId === nativeProviderId) {
          throw new InvalidArgumentError('恢复原生默认请使用 --clear [wireApi]');
        }
        const profiles = await api.providers({ deviceId });
        const target = profiles.find((p) => p.id === normalizedId);
        if (!target || target.mode !== 'proxy' || !target.wireApi) {
          throw new Error(`未找到代理模型通道「${normalizedId}」。`);
        }
        const { defaults } = await api.setProviderDefault(target.wireApi, target.id, { deviceId });
        printDefaults(defaults, new Map(profiles.map((p) => [p.id, p.label])));
        return;
      }

      const [{ defaults }, profiles] = await Promise.all([
        api.providerDefaults({ deviceId }),
        api.providers({ deviceId }),
      ]);
      printDefaults(defaults, new Map(profiles.map((p) => [p.id, p.label])));
    },
  );
providerCommand
  .command('probe')
  .description('不落盘直接验证草稿代理网关的连通性、鉴权与上游 /models')
  .addOption(
    new Option('--wire-api <wireApi>', '上游协议类型')
      .choices([...providerWireApis])
      .makeOptionMandatory(),
  )
  .requiredOption('--base-url <url>', '网关 Base URL（http/https）')
  .option('--api-key-env <env>', '本机环境变量名')
  .option('--api-key <key>', '临时用于验证的 API Key')
  .option('--existing-id <id>', '复用已保存通道的凭据')
  .option(
    '--header <name:value>',
    '非敏感自定义请求头（可重复指定）',
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .action(
    async (opts: {
      wireApi: ProviderWireApi;
      baseUrl: string;
      apiKeyEnv?: string;
      apiKey?: string;
      existingId?: string;
      header: string[];
    }) => {
      const publicHeaders = parseHeaderPairs(opts.header);
      output(
        await client().probeProviderDraft({
          wireApi: opts.wireApi,
          baseUrl: opts.baseUrl,
          ...(Object.keys(publicHeaders).length && { publicHeaders }),
          ...(opts.apiKeyEnv && { apiKeyEnv: opts.apiKeyEnv }),
          ...(opts.apiKey !== undefined && { apiKey: opts.apiKey }),
          ...(opts.existingId && { existingId: opts.existingId }),
        }),
      );
    },
  );
providerCommand
  .command('test <id>')
  .description('测试模型通道连通性与可用模型探测')
  .action(async (id: string) => output(await client().probeProvider(id)));
providerCommand
  .command('models <id>')
  .description('从上游代理网关拉取实时可用模型目录')
  .option('--refresh', '跳过缓存强制重新向上游查询')
  .action(async (id: string, opts: { refresh?: boolean }) =>
    output(await client().providerModels(id, { refresh: opts.refresh })),
  );
providerCommand
  .command('remove <id>')
  .description('删除一个自定义代理模型通道')
  .action(async (id: string) => output(await client().deleteProvider(id)));
const providerExtCommand = providerCommand
  .command('extension')
  .description('安装与管理本机代理网关扩展（provider-extensions.json）');
providerExtCommand
  .command('list')
  .description('列出已安装的代理网关扩展模块及元数据')
  .action(async () => output(await listProviderExtensionEntries(config.state, process.env)));
providerExtCommand
  .command('add <targets...>')
  .description(
    '安装并注册一个或多个代理网关扩展（支持 npm 包名、.tgz 或本地模块路径，重启服务后生效）',
  )
  .option('--options <json>', '传递给扩展 create() 的 JSON 对象配置（仅单目标时可用）')
  .option('--registry <url>', '指定 npm registry 地址（默认沿用本机配置或已记录的 registry）')
  .option('--upgrade', '强制从 npm 重新安装最新版本（沿用已记录的 registry）', false)
  .action(
    async (targets: string[], opts: { options?: string; registry?: string; upgrade?: boolean }) => {
      const result = await addProviderExtensionEntries(config.state, targets, {
        options: parseJsonOptions(opts.options),
        registry: opts.registry,
        upgrade: opts.upgrade,
        env: process.env,
      });
      output(result);
      if (await isLocalDaemonReachable(config.port)) {
        const hasManagedPid = Boolean(readLiveDaemonPid(config.state));
        console.error(
          hasManagedPid
            ? '提示：检测到本机 Pier 后台服务正在运行，执行 pier connect --restart 重启后新代理网关扩展即可生效。'
            : '提示：检测到本机 Pier 服务正在运行，请重启当前 pier serve 进程以加载新代理网关扩展。',
        );
      }
    },
  );
providerExtCommand
  .command('remove <target>')
  .description('从扩展清单移除指定的代理网关扩展（支持扩展 ID、npm 包名或模块路径）')
  .action(async (target: string) => {
    const result = await removeProviderExtensionEntry(config.state, target, process.env);
    output(result);
    if (await isLocalDaemonReachable(config.port)) {
      const hasManagedPid = Boolean(readLiveDaemonPid(config.state));
      console.error(
        hasManagedPid
          ? '提示：检测到本机 Pier 后台服务正在运行，执行 pier connect --restart 重启后变更即可生效。'
          : '提示：检测到本机 Pier 服务正在运行，请重启当前 pier serve 进程使变更生效。',
      );
    }
  });
const runtimeCommand = program
  .command('runtime')
  .description('安装与管理本机运行时扩展（runtimes.json），零手改 JSON 即可接入 Codex/Claude/Agy');
runtimeCommand
  .command('status')
  .description('查看本机运行时托管进程和活跃会话统计')
  .action(async () => output(await inspectRuntimeBroker(config.state)));
runtimeCommand
  .command('stop')
  .description('停止空闲的本机运行时托管进程')
  .option('--force', '强制停止，包括活跃会话', false)
  .action(async (opts: { force: boolean }) =>
    output(await stopRuntimeBroker(config.state, { force: opts.force })),
  );
runtimeCommand
  .command('list')
  .description('列出当前已注册的本机运行时扩展')
  .action(async () => output(await listRuntimeEntries(config.state, process.env)));
runtimeCommand
  .command('add <targets...>')
  .description(
    `安装并注册一个或多个运行时（支持简称 ${Object.keys(builtinRuntimeAliases).join(' / ')}、npm 包名、.tgz 或本地模块路径）`,
  )
  .option('--options <json>', '传递给扩展 create() 的 JSON 对象配置（仅单目标时可用）')
  .option(
    '--registry <url>',
    '指定 npm registry 地址（默认沿用本机配置，官方包 404 时自动回退 npmjs）',
  )
  .option('--upgrade', '强制从 npm 重新安装最新版本', false)
  .action(
    async (targets: string[], opts: { options?: string; registry?: string; upgrade?: boolean }) => {
      const result = await addRuntimeEntries(config.state, targets, {
        options: parseJsonOptions(opts.options),
        registry: opts.registry,
        upgrade: opts.upgrade,
        env: process.env,
      });
      output(result);
      if (await isLocalDaemonReachable(config.port)) {
        const hasManagedPid = Boolean(readLiveDaemonPid(config.state));
        console.error(
          hasManagedPid
            ? '提示：检测到本机 Pier 后台服务正在运行，执行 pier connect --restart 重启后新运行时即可生效。'
            : '提示：检测到本机 Pier 服务正在运行，请重启当前 pier serve 进程以加载新运行时。',
        );
      }
      if (result.added.some((item) => item.id === 'agy-app')) {
        console.error(
          '提示：agy-app 运行时需要本机或桌面端开启对应的 Sidecar 服务才能发现并读写活跃会话；未开启时仅完成扩展注册。',
        );
      }
    },
  );
runtimeCommand
  .command('remove <target>')
  .description('从本机运行时清单移除指定扩展（支持简称、ID、包名或模块路径）')
  .action(async (target: string) => {
    const result = await removeRuntimeEntry(config.state, target, process.env);
    output(result);
    if (await isLocalDaemonReachable(config.port)) {
      const hasManagedPid = Boolean(readLiveDaemonPid(config.state));
      console.error(
        hasManagedPid
          ? '提示：检测到本机 Pier 后台服务正在运行，执行 pier connect --restart 重启后变更即可生效。'
          : '提示：检测到本机 Pier 服务正在运行，请重启当前 pier serve 进程使变更生效。',
      );
    }
  });
const cliExtCommand = program
  .command('extension')
  .description('管理可插拔 CLI 扩展命令（cli-extensions.json）');
cliExtCommand
  .command('list')
  .description('列出已注册的 CLI 扩展模块')
  .action(async () => output(await readCliExtensionEntries(config.state, process.env)));
cliExtCommand
  .command('add <modulePath>')
  .description('校验并注册一个 CLI 扩展模块（立即在 pier 命令中可用）')
  .option('--options <json>', '传递给扩展 register() 的 JSON 对象配置')
  .action(async (modulePath: string, opts: { options?: string }) =>
    output(
      await addCliExtensionEntry(
        config.state,
        modulePath,
        parseJsonOptions(opts.options),
        process.env,
      ),
    ),
  );
cliExtCommand
  .command('remove <modulePath>')
  .description('从 CLI 扩展清单移除指定模块')
  .action(async (modulePath: string) =>
    output(await removeCliExtensionEntry(config.state, modulePath, process.env)),
  );
program
  .command('events')
  .description('订阅原生会话事件，每行一个 JSON 对象')
  .option('--after <cursor>', '从指定事件游标继续')
  .option('--session <id>', '只接收这段会话的事件')
  .action((opts) => {
    if (opts.after !== undefined && !/^[0-9]{1,15}$/.test(opts.after))
      throw new Error('游标应为非负整数');
    const close = client().subscribe((event) => console.log(JSON.stringify(event)), {
      after: opts.after === undefined ? undefined : Number(opts.after),
      session: opts.session,
      onReady: (cursor, reset) =>
        console.error(JSON.stringify({ type: reset ? 'reset' : 'ready', cursor })),
      onError: (message, closed) => {
        console.error(message);
        if (closed) process.exitCode = 1;
      },
    });
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  });
program
  .command('wait <session>')
  .description('基于原生事件流等待指定会话到达目标状态（无需轮询）')
  .addOption(
    new Option('--until <target>', '等待目标状态')
      .choices([...sessionWaitTargets])
      .default('turn_end'),
  )
  .option('--after <cursor>', '可选起始事件游标（非负整数）')
  .option('--timeout <seconds>', '最长等待秒数（1 至 300，默认 30）', countOption(300))
  .action(
    async (
      sessionId: string,
      opts: { until: SessionWaitUntil; after?: string; timeout?: number },
    ) => {
      if (opts.after !== undefined && !/^[0-9]{1,15}$/.test(opts.after)) {
        throw new InvalidArgumentError('游标应为非负整数');
      }
      output(
        await client().waitSession(sessionId, {
          until: opts.until,
          ...(opts.after !== undefined && { afterCursor: Number(opts.after) }),
          ...(opts.timeout !== undefined && { timeoutSeconds: opts.timeout }),
        }),
      );
    },
  );
const grantCommand = program
  .command('grant')
  .description('签发、列出或撤销免密短效的单会话能力凭证');
grantCommand
  .command('create <session>')
  .description('为指定会话签发免密短效单会话能力凭证')
  .addOption(
    new Option('--mode <mode>', '凭证权限：只读或允许续聊')
      .choices([...shareModes])
      .default('read-only'),
  )
  .option('--ttl <seconds>', '有效时长（秒，60 至 2592000，默认 3600）', (text: string) => {
    if (!/^[1-9]\d*$/.test(text) || Number(text) < 60 || Number(text) > 2_592_000)
      throw new InvalidArgumentError('请指定 60 到 2592000 的整数秒');
    return Number(text);
  })
  .option('--subject <subject>', '可选调用主体标识（仅用于审计展示）')
  .action(async (sessionId: string, opts: { mode: ShareMode; ttl?: number; subject?: string }) => {
    output(
      await client().issueSessionGrant(sessionId, {
        mode: opts.mode,
        ...(opts.ttl !== undefined && { ttlSeconds: opts.ttl }),
        ...(opts.subject && { subject: opts.subject }),
      }),
    );
  });
grantCommand
  .command('list <session>')
  .description('列出指定会话当前有效的单会话能力凭证')
  .action(async (sessionId: string) => output(await client().listSessionGrants(sessionId)));
grantCommand
  .command('revoke <session> <grantId>')
  .description('立即撤销指定的单会话能力凭证')
  .action(async (sessionId: string, grantId: string) =>
    output(await client().revokeSessionGrant(sessionId, grantId)),
  );
program
  .command('trace <requestId>')
  .description('查看一次发送登记、原生回执或错误')
  .action(async (id) => output(await client().operation(id)));
const shareCommand = program
  .command('share')
  .description('创建、查看、改密或撤销单会话密码分享链接');
function generateSharePassword(length = 12) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = randomBytes(length);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
shareCommand
  .command('create <session>')
  .description('为指定单个会话创建密码保护的隔离分享链接')
  .option('--password <password>', '访问密码（至少 6 位，省略时自动生成 12 位随机密码）')
  .addOption(
    new Option('--mode <mode>', '分享权限：只读查看或允许续聊')
      .choices([...shareModes])
      .default('read-only'),
  )
  .option('--ttl <hours>', '有效时长（小时，1 至 8760；省略为永久有效）', countOption(8760))
  .option('--origin <url>', '用于拼接分享链接的访问地址，默认本机地址')
  .action(
    async (
      sessionId: string,
      opts: { password?: string; mode: ShareMode; ttl?: number; origin?: string },
    ) => {
      const generated = !opts.password;
      const password = opts.password ?? generateSharePassword();
      const share = await client().createSessionShare(sessionId, {
        password,
        mode: opts.mode,
        ttlHours: opts.ttl ?? null,
      });
      const origin = (opts.origin ?? base).replace(/\/$/, '');
      output({
        ...share,
        url: origin + '/#share=' + share.id,
        ...(generated && { password }),
      });
    },
  );
shareCommand
  .command('list <session>')
  .description('列出指定会话当前有效的分享链接')
  .action(async (sessionId: string) => output(await client().listSessionShares(sessionId)));
shareCommand
  .command('password <session> <shareId>')
  .description('修改单会话分享密码并立即令旧访客会话失效')
  .requiredOption('--password <password>', '新的访问密码（至少 6 位）')
  .action(async (sessionId: string, shareId: string, opts: { password: string }) =>
    output(await client().updateSessionSharePassword(sessionId, shareId, opts.password)),
  );
shareCommand
  .command('revoke <session> <shareId>')
  .description('立即撤销单会话分享链接')
  .action(async (sessionId: string, shareId: string) =>
    output(await client().revokeSessionShare(sessionId, shareId)),
  );
let plugins: PierPlugin[] = [];
let pluginLoadFailures: PluginLoadFailure[] = [];
let pluginManagement: PluginManagement | undefined;
type SkillTargetName = 'agents' | 'claude' | 'codex';
interface SkillTargetInfo {
  target: string;
  hostDir: string;
  skillRoot: string;
  path: string;
  fromEnv?: boolean;
}
interface SkillFingerprint {
  cli: string;
  plugins: string[];
  marker: string;
}
interface OwnedSkillBundle {
  pluginId: string;
  version: string;
  bundle: ResolvedPluginSkillBundle;
  renderedSkillMd: string;
}
interface SkippedSkillConflict {
  name: string;
  pluginId: string;
  path: string;
  reason: string;
}
const skillTargetSpecs: ReadonlyArray<{ name: SkillTargetName; hostRel: string }> = [
  { name: 'agents', hostRel: '.agents' },
  { name: 'claude', hostRel: '.claude' },
  { name: 'codex', hostRel: '.codex' },
];
const skillMarkerPattern = /<!--\s*pier-skill:\s*cli=(\S+)\s+plugins=(\S*)\s*-->/;
function skillTargets(
  target: SkillTargetName | 'all' = 'all',
  env: NodeJS.ProcessEnv = process.env,
): SkillTargetInfo[] {
  const home = env.HOME || homedir();
  const specs =
    target === 'all' ? skillTargetSpecs : skillTargetSpecs.filter((item) => item.name === target);
  const resolved: SkillTargetInfo[] = specs.map((item) => {
    const hostDir = join(home, item.hostRel);
    const skillRoot = join(hostDir, 'skills');
    return {
      target: item.name,
      hostDir,
      skillRoot,
      path: join(skillRoot, 'ai-pier', 'SKILL.md'),
    };
  });
  if (target === 'all' && env.PIER_SKILL_ROOTS?.trim()) {
    const seenRoots = new Set(resolved.map((item) => resolve(item.skillRoot)));
    for (const rawRoot of env.PIER_SKILL_ROOTS.split(',')) {
      const trimmed = rawRoot.trim();
      if (!trimmed) continue;
      if (!isAbsolute(trimmed)) {
        throw new Error('PIER_SKILL_ROOTS entries must be absolute paths: ' + trimmed);
      }
      const normalized = resolve(trimmed);
      if (seenRoots.has(normalized)) continue;
      seenRoots.add(normalized);
      resolved.push({
        target: 'custom:' + normalized,
        hostDir: normalized,
        skillRoot: normalized,
        path: join(normalized, 'ai-pier', 'SKILL.md'),
        fromEnv: true,
      });
    }
  }
  return resolved;
}
function currentSkillFingerprint(loaded: readonly PierPlugin[] = plugins): SkillFingerprint {
  const pluginSpecs = loaded.map((p) => `${p.id}@${p.version ?? '0.0.0'}`).sort();
  const pluginsValue = pluginSpecs.length ? pluginSpecs.join(',') : 'none';
  return {
    cli: cliVersion,
    plugins: pluginSpecs,
    marker: `<!-- pier-skill: cli=${cliVersion} plugins=${pluginsValue} -->`,
  };
}
function parseSkillFingerprint(content: string): SkillFingerprint | undefined {
  const match = skillMarkerPattern.exec(content);
  if (!match) return undefined;
  const cli = match[1];
  const rawPlugins = match[2];
  const parsedPlugins =
    !rawPlugins || rawPlugins === 'none'
      ? []
      : rawPlugins
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
          .sort();
  const pluginsValue = parsedPlugins.length ? parsedPlugins.join(',') : 'none';
  return {
    cli,
    plugins: parsedPlugins,
    marker: `<!-- pier-skill: cli=${cli} plugins=${pluginsValue} -->`,
  };
}
function injectSkillMarker(markdown: string, marker: string): string {
  const header = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(markdown);
  if (header) {
    const head = markdown.slice(0, header[0].length);
    const rest = markdown.slice(header[0].length).replace(/^\r?\n/, '');
    return `${head}\n${marker}\n\n${rest}`;
  }
  return `${marker}\n\n${markdown}`;
}
function warnPluginFailures(failures: readonly PluginLoadFailure[]) {
  for (const failure of failures) {
    const target = failure.id ?? failure.module;
    const suffix =
      failure.hint && !failure.error.includes('pier plugin remove') ? ` ${failure.hint}` : '';
    console.error(`[pier] Warning: skipping plugin "${target}": ${failure.error}${suffix}`);
  }
}
async function listRelativeFiles(rootDir: string, prefix = ''): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const entries = await readdir(rootDir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listRelativeFiles(full, rel)));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out.sort();
}
async function pruneEmptyDirs(rootDir: string): Promise<void> {
  if (!existsSync(rootDir)) return;
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const child = join(rootDir, entry.name);
    await pruneEmptyDirs(child);
    const remaining = await readdir(child);
    if (remaining.length === 0) {
      await rm(child, { recursive: true, force: true });
    }
  }
}
async function inspectManagedSkillOwner(
  skillDir: string,
): Promise<
  | { state: 'missing' }
  | { state: 'managed'; pluginId: string; version: string; marker: string; content: string }
  | { state: 'unmanaged' }
> {
  if (!existsSync(skillDir)) return { state: 'missing' };
  const dirStat = await lstat(skillDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return { state: 'unmanaged' };
  const skillMdPath = join(skillDir, 'SKILL.md');
  if (!existsSync(skillMdPath)) return { state: 'unmanaged' };
  const fileStat = await lstat(skillMdPath);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) return { state: 'unmanaged' };
  const content = await readFile(skillMdPath, 'utf8');
  const parsed = parseManagedSkillMarker(content);
  if (!parsed) return { state: 'unmanaged' };
  return { state: 'managed', ...parsed, content };
}
async function collectPluginSkillBundles(
  loaded: readonly PierPlugin[],
): Promise<OwnedSkillBundle[]> {
  const items: OwnedSkillBundle[] = [];
  for (const plugin of loaded) {
    if (!plugin.skills) continue;
    try {
      const bundles = await resolvePluginSkillBundles(plugin);
      const version = plugin.version ?? '0.0.0';
      for (const bundle of bundles) {
        items.push({
          pluginId: plugin.id,
          version,
          bundle,
          renderedSkillMd: renderManagedSkillMarkdown(plugin.id, version, bundle),
        });
      }
    } catch (error) {
      console.error(
        `[pier] Warning: failed to resolve skill bundles for plugin "${plugin.id}": ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  return items;
}
async function syncBundleReferences(
  skillDir: string,
  references: Readonly<Record<string, string>>,
): Promise<void> {
  const refsRoot = resolve(skillDir, 'references');
  const expectedEntries = Object.entries(references);
  if (expectedEntries.length === 0) {
    if (existsSync(refsRoot)) {
      const refsStat = await lstat(refsRoot);
      if (refsStat.isDirectory() && !refsStat.isSymbolicLink()) {
        await rm(refsRoot, { recursive: true, force: true });
      }
    }
    return;
  }
  await mkdir(refsRoot, { recursive: true });
  const expectedKeys = new Set<string>();
  for (const [relPath, content] of expectedEntries) {
    validateSkillReferencePath(relPath);
    expectedKeys.add(relPath);
    const dest = resolve(refsRoot, ...relPath.split('/'));
    const rel = relative(refsRoot, dest);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('Invalid plugin skill reference path: ' + relPath);
    }
    await mkdir(dirname(dest), { recursive: true });
    if (existsSync(dest)) {
      const st = await lstat(dest);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('Refusing to overwrite non-regular reference file: ' + dest);
      }
    }
    await writeFile(dest, content);
  }
  const actualFiles = await listRelativeFiles(refsRoot);
  for (const existingRel of actualFiles) {
    if (!expectedKeys.has(existingRel)) {
      await rm(resolve(refsRoot, ...existingRel.split('/')), { force: true });
    }
  }
  await pruneEmptyDirs(refsRoot);
}
async function syncPluginSkillsInRoot(
  skillRoot: string,
  ownedBundles: readonly OwnedSkillBundle[],
  activePluginIds: ReadonlySet<string>,
): Promise<{ written: string[]; skipped: SkippedSkillConflict[]; removed: string[] }> {
  const written: string[] = [];
  const skipped: SkippedSkillConflict[] = [];
  const removed: string[] = [];

  for (const item of ownedBundles) {
    const skillDir = join(skillRoot, item.bundle.name);
    const skillMdPath = join(skillDir, 'SKILL.md');
    const owner = await inspectManagedSkillOwner(skillDir);
    if (owner.state === 'unmanaged') {
      skipped.push({
        name: item.bundle.name,
        pluginId: item.pluginId,
        path: skillMdPath,
        reason: 'unmanaged_existing_skill',
      });
      continue;
    }
    if (owner.state === 'managed' && owner.pluginId !== item.pluginId) {
      skipped.push({
        name: item.bundle.name,
        pluginId: item.pluginId,
        path: skillMdPath,
        reason: `owned_by_${owner.pluginId}`,
      });
      continue;
    }
    await mkdir(skillDir, { recursive: true });
    await writeFile(skillMdPath, item.renderedSkillMd);
    await syncBundleReferences(skillDir, item.bundle.references);
    written.push(skillMdPath);
  }

  if (activePluginIds.size > 0 && existsSync(skillRoot)) {
    const expectedByPlugin = new Map<string, Set<string>>();
    for (const id of activePluginIds) expectedByPlugin.set(id, new Set());
    for (const item of ownedBundles) {
      expectedByPlugin.get(item.pluginId)?.add(item.bundle.name);
    }
    const entries = await readdir(skillRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'ai-pier' || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const skillDir = join(skillRoot, entry.name);
      const owner = await inspectManagedSkillOwner(skillDir);
      if (
        owner.state === 'managed' &&
        activePluginIds.has(owner.pluginId) &&
        !expectedByPlugin.get(owner.pluginId)?.has(entry.name)
      ) {
        await rm(skillDir, { recursive: true, force: true });
        removed.push(skillDir);
      }
    }
  }

  return { written, skipped, removed };
}
async function removeManagedPluginSkills(removedPluginId: string): Promise<string[]> {
  const removed: string[] = [];
  for (const target of skillTargets('all')) {
    if (!existsSync(target.skillRoot)) continue;
    const entries = await readdir(target.skillRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'ai-pier' || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const skillDir = join(target.skillRoot, entry.name);
      const owner = await inspectManagedSkillOwner(skillDir);
      if (owner.state === 'managed' && owner.pluginId === removedPluginId) {
        await rm(skillDir, { recursive: true, force: true });
        removed.push(skillDir);
      }
    }
  }
  return removed;
}
const pluginCommand = program.command('plugin').description('管理全栈插件（plugins.json）');
pluginCommands(pluginCommand, config.state, output);
pluginCommand.command('list').action(async () => output(await listPluginEntries(config.state)));
async function syncSkillsAfterPluginChange(opts: {
  mode: 'add' | 'remove';
  addedPluginIds?: readonly string[];
  removedPluginId?: string;
}): Promise<{
  refreshed: string[];
  removed: string[];
  skipped: SkippedSkillConflict[];
}> {
  const refreshed: string[] = [];
  const removed: string[] = [];
  const skipped: SkippedSkillConflict[] = [];
  const { plugins: loaded, failures } = await loadPluginsIsolated(config.state, process.env);
  warnPluginFailures(failures);

  const allTargets = skillTargets('all');
  const existingCore = allTargets.filter(({ path }) => existsSync(path));
  if (existingCore.length) {
    const content = await composedSkill(loaded);
    for (const { path } of existingCore) {
      await writeFile(path, content);
      refreshed.push(path);
    }
  }

  if (opts.mode === 'add') {
    const ownedBundles = await collectPluginSkillBundles(loaded);
    const activeIds = new Set<string>([...loaded.map((p) => p.id), ...(opts.addedPluginIds ?? [])]);
    const detectedTargets = allTargets.filter(
      (target) => existsSync(target.path) || existsSync(target.hostDir) || Boolean(target.fromEnv),
    );
    for (const target of detectedTargets) {
      if (ownedBundles.length === 0 && !existsSync(target.skillRoot)) continue;
      const res = await syncPluginSkillsInRoot(target.skillRoot, ownedBundles, activeIds);
      refreshed.push(...res.written);
      removed.push(...res.removed);
      skipped.push(...res.skipped);
    }
  } else if (opts.removedPluginId) {
    removed.push(...(await removeManagedPluginSkills(opts.removedPluginId)));
  }

  return { refreshed, removed, skipped };
}
async function reportChange<T extends { restartRequired?: boolean } & Record<string, unknown>>(
  result: T,
  syncOpts: {
    mode: 'add' | 'remove';
    addedPluginIds?: readonly string[];
    removedPluginId?: string;
  },
) {
  let skillsRefreshed: string[] = [];
  let skillsRemoved: string[] = [];
  let skillsSkipped: SkippedSkillConflict[] = [];
  try {
    const synced = await syncSkillsAfterPluginChange(syncOpts);
    skillsRefreshed = synced.refreshed;
    skillsRemoved = synced.removed;
    skillsSkipped = synced.skipped;
  } catch (error) {
    console.error(
      '本地 Skill 自动同步失败（可执行 pier skill install --target all 手动刷新）：' +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  output({
    ...result,
    skillsRefreshed,
    ...(skillsRemoved.length > 0 && { skillsRemoved }),
    ...(skillsSkipped.length > 0 && { skillsSkipped }),
  });
  if (skillsRefreshed.length) {
    console.error('已自动同步本地 Skill：' + skillsRefreshed.join(', '));
  }
  if (skillsRemoved.length) {
    console.error('已清理托管插件 Skill：' + skillsRemoved.join(', '));
  }
  for (const item of skillsSkipped) {
    console.error(
      `提示：已跳过插件 "${item.pluginId}" 的 Skill "${item.name}"（${item.path} 存在非托管或归属其他插件的 Skill，未覆盖）。`,
    );
  }
  if (result.restartRequired && (await isLocalDaemonReachable(config.port)))
    console.error('检测到正在运行的 Pier 服务。执行 pier connect --restart 使插件变更生效。');
}
pluginCommand
  .command('add <targets...>')
  .option('--options <json>')
  .option('--registry <url>')
  .option('--upgrade')
  .action(
    async (targets: string[], opts: { options?: string; registry?: string; upgrade?: boolean }) => {
      const result = await addPluginEntries(config.state, targets, {
        ...opts,
        options: parseJsonOptions(opts.options),
      });
      await reportChange(result, {
        mode: 'add',
        addedPluginIds: result.added.map((item) => item.id),
      });
    },
  );
pluginCommand.command('remove <target>').action(async (target: string) => {
  const result = await removePluginEntry(config.state, target);
  await reportChange(result, { mode: 'remove', removedPluginId: result.id });
});
async function composedSkill(loaded: readonly PierPlugin[] = plugins) {
  const fp = currentSkillFingerprint(loaded);
  const baseSkill = injectSkillMarker(await readFile(resolveBundledSkillPath(), 'utf8'), fp.marker);
  const parts = [baseSkill];
  for (const plugin of loaded) {
    if (plugin.skillSummary !== undefined) {
      if (plugin.skillSummary.trim()) parts.push(plugin.skillSummary);
    } else if (plugin.skill) {
      parts.push(typeof plugin.skill === 'string' ? plugin.skill : await plugin.skill());
    }
  }
  return parts.join('\n');
}
function resolveBundledSkillPath(): string {
  const candidates = [
    fileURLToPath(new URL('../../../skills/ai-pier/SKILL.md', import.meta.url)),
    fileURLToPath(new URL('../../skills/ai-pier/SKILL.md', import.meta.url)),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error('未找到内置的 ai-pier SKILL.md，请确认 @ai-pier/cli 安装完整。');
  }
  return found;
}
const skillCommand = program
  .command('skill')
  .description('输出或安装内置的 ai-pier Agent Skill（帮助其他 Agent 零摸索掌握 pier CLI）');
skillCommand
  .command('print')
  .description('输出核心 Skill 和所有已安装插件贡献的章节')
  .action(async () => {
    const content = await composedSkill();
    process.stdout.write(content);
  });
skillCommand
  .command('path')
  .description('输出内置 ai-pier SKILL.md 绝对路径')
  .action(() => {
    output({ path: resolveBundledSkillPath() });
  });
skillCommand
  .command('status')
  .description('检查本机已安装的 ai-pier Skill 及插件独立 Skill 是否与当前 CLI 版本和插件组合同步')
  .action(async () => {
    const currentFp = currentSkillFingerprint();
    const ownedBundles = await collectPluginSkillBundles(plugins);
    const current = {
      ...currentFp,
      pluginSkills: ownedBundles.map((item) => ({
        name: item.bundle.name,
        pluginId: item.pluginId,
        version: item.version,
        references: Object.keys(item.bundle.references).sort(),
      })),
    };
    const targets = await Promise.all(
      skillTargets('all').map(async ({ target, path, skillRoot }) => {
        const coreInstalled = existsSync(path);
        const found = coreInstalled
          ? parseSkillFingerprint(await readFile(path, 'utf8'))
          : undefined;
        const coreUpToDate = Boolean(coreInstalled && found && found.marker === currentFp.marker);

        const pluginSkills = await Promise.all(
          ownedBundles.map(async (item) => {
            const skillDir = join(skillRoot, item.bundle.name);
            const skillMdPath = join(skillDir, 'SKILL.md');
            const owner = await inspectManagedSkillOwner(skillDir);
            if (owner.state === 'missing') {
              return {
                name: item.bundle.name,
                pluginId: item.pluginId,
                path: skillMdPath,
                installed: false,
                managed: false,
                upToDate: false,
              };
            }
            if (owner.state === 'unmanaged') {
              return {
                name: item.bundle.name,
                pluginId: item.pluginId,
                path: skillMdPath,
                installed: true,
                managed: false,
                upToDate: false,
                conflict: 'unmanaged',
              };
            }
            if (owner.pluginId !== item.pluginId) {
              return {
                name: item.bundle.name,
                pluginId: item.pluginId,
                path: skillMdPath,
                installed: true,
                managed: false,
                upToDate: false,
                conflict: 'owned_by_other_plugin',
                ownerPluginId: owner.pluginId,
              };
            }
            const driftedFiles: string[] = [];
            if (owner.content !== item.renderedSkillMd) {
              driftedFiles.push('SKILL.md');
            }
            const refsRoot = resolve(skillDir, 'references');
            const expectedRefKeys = Object.keys(item.bundle.references).sort();
            const actualRefKeys = await listRelativeFiles(refsRoot);
            const expectedRefSet = new Set(expectedRefKeys);
            for (const key of expectedRefKeys) {
              const refPath = resolve(refsRoot, ...key.split('/'));
              if (!existsSync(refPath)) {
                driftedFiles.push('references/' + key);
                continue;
              }
              const actual = await readFile(refPath, 'utf8');
              if (actual !== item.bundle.references[key]) {
                driftedFiles.push('references/' + key);
              }
            }
            for (const key of actualRefKeys) {
              if (!expectedRefSet.has(key)) {
                driftedFiles.push('references/' + key);
              }
            }
            return {
              name: item.bundle.name,
              pluginId: item.pluginId,
              path: skillMdPath,
              installed: true,
              managed: true,
              version: owner.version,
              upToDate: driftedFiles.length === 0,
              ...(driftedFiles.length > 0 && { driftedFiles }),
            };
          }),
        );

        const anyPluginInstalled = pluginSkills.some((item) => item.installed);
        const allPluginUpToDate = pluginSkills.every((item) => item.upToDate);
        const targetUpToDate = coreInstalled
          ? coreUpToDate && allPluginUpToDate
          : anyPluginInstalled
            ? allPluginUpToDate
            : false;

        return {
          target,
          path,
          installed: coreInstalled,
          upToDate: targetUpToDate,
          ...(found && { cli: found.cli, plugins: found.plugins, marker: found.marker }),
          ...(pluginSkills.length > 0 && { pluginSkills }),
        };
      }),
    );
    const activeTargets = targets.filter(
      (item) => item.installed || (item.pluginSkills?.some((skill) => skill.installed) ?? false),
    );
    const upToDate = activeTargets.length > 0 && activeTargets.every((item) => item.upToDate);
    output({ upToDate, targets, current });
  });
skillCommand
  .command('install')
  .description('将 ai-pier Skill 及插件独立 Skill 安装到本机 Agent Skill 目录')
  .addOption(
    new Option('--target <target>', '安装目标目录集合')
      .choices(['agents', 'claude', 'codex', 'all'])
      .default('agents'),
  )
  .action(async (opts: { target: SkillTargetName | 'all' }) => {
    const src = resolveBundledSkillPath();
    const content = await composedSkill();
    const ownedBundles = await collectPluginSkillBundles(plugins);
    const activeIds = new Set(plugins.map((p) => p.id));
    const resolvedTargets = skillTargets(opts.target);
    const installed: string[] = [];
    const pluginSkills: string[] = [];
    const skipped: SkippedSkillConflict[] = [];
    for (const target of resolvedTargets) {
      await mkdir(dirname(target.path), { recursive: true });
      await writeFile(target.path, content);
      installed.push(target.path);
      if (ownedBundles.length > 0 || existsSync(target.skillRoot)) {
        const res = await syncPluginSkillsInRoot(target.skillRoot, ownedBundles, activeIds);
        pluginSkills.push(...res.written);
        skipped.push(...res.skipped);
      }
    }
    output({
      installed,
      ...(pluginSkills.length > 0 && { pluginSkills }),
      ...(skipped.length > 0 && { skipped }),
      source: src,
    });
    for (const item of skipped) {
      console.error(
        `提示：已跳过插件 "${item.pluginId}" 的 Skill "${item.name}"（${item.path} 存在非托管或归属其他插件的 Skill，未覆盖）。`,
      );
    }
  });
program
  .command('doctor')
  .description('检查连接和来源发现，不输出对话内容')
  .action(async () => {
    const local = client();
    const [list, runtimes, pluginDiagnostics] = await Promise.all([
      local.list(),
      local.runtimes(),
      local
        .requestJson<{
          loaded: string[];
          failures: PluginLoadFailure[];
        }>('/api/plugins/diagnostics')
        .catch(() => undefined),
    ]);
    const pluginIssues = pluginDiagnostics?.failures ?? [];
    output({
      url: base,
      runtimes,
      projects: config.roots,
      counts: Object.fromEntries(
        runtimes.map(({ id }) => [id, list.sessions.filter((s) => s.agent === id).length]),
      ),
      issues: list.issues,
      pluginIssues,
      ...(runtimes.length === 0 && {
        hint: '尚未配置运行时扩展，可执行: pier runtime add codex claude agy-app（然后重启服务）',
      }),
    });
    if (list.issues.length || pluginIssues.length) process.exitCode = 1;
  });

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
