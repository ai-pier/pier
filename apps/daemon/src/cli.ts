import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { text as readText } from 'node:stream/consumers';
import { randomBytes, randomUUID } from 'node:crypto';
import { Command, InvalidArgumentError, Option } from 'commander';
import { conversationLimits } from '@ai-pier/core/agent-view';
import {
  agentIdPattern,
  matterSessionRoles,
  matterSessionWorkStates,
  type MatterSessionWorkState,
  type MatterSessionRole,
  pierMcpAccessModes,
  providerIdPattern,
  providerWireApis,
  sessionMentionModes,
  sessionWaitTargets,
  shareModes,
  type PierMcpAccess,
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
  loadRuntimes,
  removeRuntimeEntry,
} from './runtimes.ts';
import { PierService } from '@ai-pier/core/service';
import { pierMcpServers, PierClientError } from '@ai-pier/sdk';
import { openLocalPier } from '@ai-pier/sdk/local';
import { buildServer } from './server.ts';
import { configuration, projectPolicy } from './config.ts';
import { SendJournal } from './journal.ts';
import { ProviderStore } from './provider-store.ts';
import {
  addProviderExtensionEntry,
  loadProviderExtensions,
  readProviderExtensionEntries,
  removeProviderExtensionEntry,
} from './provider-extensions.ts';
import {
  addCliExtensionEntry,
  loadCliExtensions,
  readCliExtensionEntries,
  removeCliExtensionEntry,
} from './cli-extensions.ts';
import { DevicesStore } from './devices-store.ts';
import { DeviceHub } from './device-hub.ts';
import { DeviceNode } from './device-node.ts';
import { FederatedService } from './federated-service.ts';
import { certificatePin } from './device-tls.ts';
import { readFileSync } from 'node:fs';
import { launchWorkspace } from './launcher.ts';
import { platformBrowserApproval } from './local-browser-approval.ts';
import {
  ensureBackgroundDaemon,
  isLocalDaemonReachable,
  readLiveDaemonPid,
  stopBackgroundDaemon,
} from './daemon-control.ts';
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
      '  Run `pier skill print` to read the complete CLI & Matters playbook (JSON shapes, zero-pollution rules, workflows).',
      '  Run `pier skill path` for the bundled SKILL.md path, or `pier skill install [--target agents|claude|codex|all]` to install locally.',
    ].join('\n'),
  );
const config = configuration();
const base = 'http://127.0.0.1:' + config.port;
const client = () => openLocalPier();
const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));

program
  .command('serve')
  .description('启动本地 HTTP 与 Web 服务')
  .action(async () => {
    const journal = new SendJournal(config.state);
    const providers = new ProviderStore(config.state, process.env);
    await loadProviderExtensions(config.state, process.env, providers);
    const devices = new DevicesStore(config.state);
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
    const runtimeBindings = await loadRuntimes(
      config.state,
      process.env,
      (identity) => journal.sessionMcp(identity, servers),
      (identity) => providers.forSource(journal.sessionProviders(identity)),
    );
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
      config.webhooks.sessionAclUrl,
    );
    const policy = hasPolicyConfig
      ? createWebhookHubPolicy({
          allowedOrigins: config.allowedOrigins,
          serviceTokens: config.serviceTokens,
          authResolveUrl: config.webhooks.authResolveUrl,
          enrollAuthUrl: config.webhooks.enrollAuthUrl,
          sessionAclUrl: config.webhooks.sessionAclUrl,
          webhookSecret: config.webhooks.webhookSecret,
        })
      : undefined;
    const onEvent = createWebhookEventListener({
      eventWebhookUrl: config.webhooks.eventWebhookUrl,
      webhookSecret: config.webhooks.webhookSecret,
    });
    const app = buildServer({
      service,
      journal,
      providers,
      logLevel: config.logLevel,
      hub,
      node,
      localBrowserApproval: platformBrowserApproval(),
      suggestOrigin: createTailscaleOriginSuggester(config.port),
      ...(policy && { policy }),
      ...(onEvent && { onEvent }),
      webRoot: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
    });
    for (const signal of ['SIGINT', 'SIGTERM'])
      process.once(signal, () => {
        void app.close();
      });
    await app.listen({ host: config.host, port: config.port });
    await node.start();
    process.send?.({
      type: 'pier.ready',
      canJoin: !devices.joined() && devices.list().length === 0,
    });
    app.log.info('用 open 命令打开会话列表，用 doctor 命令查看来源状态');
    if (runtimeBindings.length === 0) {
      app.log.info(
        '尚未启用本机运行时扩展；如需接管本机会话，可执行: pier runtime add codex claude agy-app',
      );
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
      if (opts.restart) {
        await stopBackgroundDaemon(config.state);
        if (await isLocalDaemonReachable(config.port)) {
          throw new Error(
            `端口 ${config.port} 上仍有非后台托管的 Pier 进程在运行，请手动重启该进程（例如 Ctrl+C 后重新执行 pier serve）。`,
          );
        }
      }
      const daemon = await ensureBackgroundDaemon(process.argv[1], {
        stateDir: config.state,
        port: config.port,
      });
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
    const [workspace, runtimes, list, tailscaleOrigin] = await Promise.all([
      local.devices(),
      local.runtimes(),
      local.list(),
      detectTailscaleServeOrigin(config.port, { timeoutMs: 1200 }).catch(() => undefined),
    ]);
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
    });
  });
program
  .command('disconnect')
  .description('解除本机与汇总中心的连接（可选同时停止后台守护进程）')
  .option('--stop', '同时停止本机后台 Pier 守护进程')
  .action(async (opts: { stop?: boolean }) => {
    let left = false;
    if (await isLocalDaemonReachable(config.port)) {
      const workspace = await client().devices();
      if (workspace.role === 'node') {
        await client().leaveDevice({ force: true });
        left = true;
      }
    }
    const stopped = opts.stop ? await stopBackgroundDaemon(config.state) : undefined;
    output({
      ok: true,
      disconnected: left,
      ...(stopped && { daemonStopped: stopped.stopped, pid: stopped.pid }),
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
          ? await ensureBackgroundDaemon(process.argv[1], {
              stateDir: config.state,
              port: config.port,
            })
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
  .action(() => {
    const journal = new SendJournal(config.state);
    try {
      const password = journal.generatedPassword();
      if (!password) throw new Error('此工作区使用已有自定义密码。也可用 pier open 获取授权链接。');
      console.log(password);
    } finally {
      journal.close();
    }
  });
program
  .command('open')
  .description('用一次性授权链接打开 Web 工作区')
  .option('--origin <url>', '工作区的 HTTPS 访问地址，默认本机环回地址')
  .option('--tailscale', '使用本机已开启的 Tailscale HTTPS 入口生成一次性授权链接')
  .option('--print', '输出 10 分钟内有效的一次性授权链接')
  .action(openWorkspace);
async function openWorkspace(opts: { origin?: string; tailscale?: boolean; print?: boolean }) {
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
  const journal = new SendJournal(config.state);
  try {
    // Force a page navigation even if the browser is showing the pre-authorization screen.
    url.searchParams.set('open', '1');
    url.hash = new URLSearchParams({ invite: journal.issueAccessLink() }).toString();
  } finally {
    journal.close();
  }
  if (opts.print) {
    console.log(url.href);
    const isLoopback = !targetOrigin && !opts.tailscale && url.origin === base;
    const isSshSession = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
    if (isLoopback && isSshSession) {
      console.error(
        `提示：检测到 SSH 远程会话，在本地浏览器打开前请先将 ${config.port} 端口转发到本地（ssh -N -L ${config.port}:127.0.0.1:${config.port} <user>@<host>）或开启 IDE 端口转发；也可改用 pier expose tailscale + pier open --tailscale --print。`,
      );
    }
  } else {
    await open(url.href);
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
  .action(async ({ access }: { access: PierMcpAccess }) => {
    const { serveAgentMcp } = await import('./agent-mcp.ts');
    await serveAgentMcp(client(), access);
  });
program
  .command('list')
  .description('输出授权范围内的会话目录')
  .action(async () => output(await client().list()));
program
  .command('show <session>')
  .description('读取指定原会话、历史和当前能力')
  .action(async (id) => output(await client().read(id)));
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
  if (!raw) return undefined;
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
        header: string[];
      },
    ) => {
      if (!providerIdPattern.test(id)) throw new InvalidArgumentError('无效的通道 ID');
      const publicHeaders = parseHeaderPairs(opts.header);
      const models = opts.models
        ?.split(',')
        .map((m) => m.trim())
        .filter(Boolean);
      if (opts.verify) {
        const probe = await client().probeProviderDraft({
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
      output(
        await client().upsertProvider({
          id,
          label: opts.label,
          wireApi: opts.wireApi,
          baseUrl: opts.baseUrl,
          ...(opts.model && { defaultModel: opts.model }),
          ...(models?.length && { models }),
          ...(Object.keys(publicHeaders).length && { publicHeaders }),
          ...(opts.apiKeyEnv && { apiKeyEnv: opts.apiKeyEnv }),
          ...(opts.apiKey !== undefined && { apiKey: opts.apiKey }),
        }),
      );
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
  .description('管理本机代理网关扩展清单（provider-extensions.json）');
providerExtCommand
  .command('list')
  .description('列出已注册的代理网关扩展模块')
  .action(async () => output(await readProviderExtensionEntries(config.state, process.env)));
providerExtCommand
  .command('add <modulePath>')
  .description('校验并注册一个代理网关扩展模块（重启服务后生效）')
  .option('--options <json>', '传递给扩展 create() 的 JSON 对象配置')
  .action(async (modulePath: string, opts: { options?: string }) =>
    output(
      await addProviderExtensionEntry(
        config.state,
        modulePath,
        parseJsonOptions(opts.options),
        process.env,
      ),
    ),
  );
providerExtCommand
  .command('remove <modulePath>')
  .description('从扩展清单移除指定的代理网关扩展模块')
  .action(async (modulePath: string) =>
    output(await removeProviderExtensionEntry(config.state, modulePath, process.env)),
  );
const runtimeCommand = program
  .command('runtime')
  .description('安装与管理本机运行时扩展（runtimes.json），零手改 JSON 即可接入 Codex/Claude/Agy');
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
const matterCommand = program
  .command('matter')
  .description('管理多级事项分组、共享记忆与多主会话递归托管');
matterCommand
  .command('list')
  .description('查看事项工作区快照或按父事项列出')
  .option('--parent <matterId>', '按父事项 ID 筛选（传 root 仅看根级）')
  .option('--all', '包含已归档事项')
  .action(async (opts: { parent?: string; all?: boolean }) =>
    output(
      opts.parent !== undefined
        ? await client().listMatters({
            parentId: opts.parent === 'root' ? null : opts.parent,
            includeArchived: !!opts.all,
          })
        : await client().mattersWorkspace(),
    ),
  );
matterCommand
  .command('create <title>')
  .description('创建事项或子事项分组')
  .option('--parent <matterId>', '上级事项 ID（支持多级嵌套）')
  .option('--summary <text>', '事项背景与目标说明')
  .option('--max-auto-rounds <n>', '默认自动推进打回上限（0-10）')
  .option('--no-auto-wake', '关闭子会话完成自动唤醒主控会话')
  .action(
    async (
      title: string,
      opts: { parent?: string; summary?: string; maxAutoRounds?: string; autoWake?: boolean },
    ) =>
      output(
        await client().createMatter({
          title,
          ...(opts.parent && { parentId: opts.parent }),
          ...(opts.summary && { summary: opts.summary }),
          policy: {
            ...(opts.maxAutoRounds !== undefined && {
              defaultMaxAutoRounds: Number(opts.maxAutoRounds),
            }),
            ...(opts.autoWake === false && { autoWakeSupervisors: false }),
          },
        }),
      ),
  );
matterCommand
  .command('show <matterId>')
  .description('查看事项上下文、继承记忆、成员会话与托管进度')
  .option('--session <sessionId>', '可选聚焦会话 ID')
  .option('--query <text>', '搜索会话花名册')
  .option('--only-active', '仅返回活跃成员')
  .option('--descendants', '包含后代事项成员')
  .action(
    async (
      matterId: string,
      opts: { session?: string; query?: string; onlyActive?: boolean; descendants?: boolean },
    ) =>
      output(
        await client().getMatter(matterId, {
          sessionId: opts.session,
          query: opts.query,
          onlyActive: opts.onlyActive,
          includeDescendants: opts.descendants,
        }),
      ),
  );
matterCommand
  .command('note <sessionId>')
  .description('更新事项会话索引')
  .addOption(new Option('--summary <text>', '简短摘要').conflicts('clearSummary'))
  .addOption(new Option('--tags <a,b>', '逗号分隔的标签').conflicts('clearTags'))
  .addOption(new Option('--state <state>', '工作状态').choices([...matterSessionWorkStates]))
  .option('--clear-summary', '清空摘要及水位')
  .option('--clear-tags', '清空标签')
  .action(
    async (
      sessionId: string,
      opts: {
        summary?: string;
        tags?: string;
        state?: MatterSessionWorkState;
        clearSummary?: boolean;
        clearTags?: boolean;
      },
    ) => {
      output(
        await client().updateMatterSessionIndex(sessionId, {
          summary: opts.clearSummary ? null : opts.summary,
          tags: opts.clearTags ? [] : opts.tags?.split(','),
          workState: opts.state,
        }),
      );
    },
  );
matterCommand
  .command('dispatch <matterId>')
  .description('派发正式事项子会话，默认继承主控配置')
  .option('--agent <agent>', '目标运行时，无主控时必填')
  .requiredOption('--goal <text>', '子任务目标')
  .option('--cwd <dir>', '工作目录，无主控时默认当前目录')
  .addOption(new Option('--text <text>', '首条指令，默认使用目标').conflicts('stdin'))
  .option('--stdin', '从标准输入读取首条指令')
  .option('--acceptance <text>', '验收标准')
  .option('--supervisor <sessionId>', '回调主控会话 ID')
  .addOption(
    new Option('--role <role>', '子会话角色').choices([...matterSessionRoles]).default('member'),
  )
  .option('--device <deviceId>', '目标设备')
  .option('--provider <id>', '模型通道')
  .option('--model <model>', '模型')
  .option('--effort <effort>', '思考深度')
  .option('--permission-mode <mode>', '权限模式')
  .addOption(
    new Option('--mcp <mode>', 'Pier MCP 访问模式')
      .choices([...pierMcpAccessModes])
      .default('read-write'),
  )
  .option('--max-auto-rounds <n>', '自动推进轮次上限', (value) => {
    const rounds = Number(value);
    if (!Number.isInteger(rounds)) throw new InvalidArgumentError('自动推进轮次必须为整数');
    return rounds;
  })
  .option('--request-id <uuid>', '幂等操作标识')
  .action(
    async (
      matterId: string,
      opts: ReplySettings & {
        agent?: string;
        goal: string;
        cwd?: string;
        text?: string;
        stdin?: boolean;
        acceptance?: string;
        supervisor?: string;
        role: MatterSessionRole;
        device?: string;
        mcp: PierMcpAccess;
        maxAutoRounds?: number;
        requestId?: string;
      },
    ) => {
      const { provider, model, effort, permissionMode } = opts;
      if (provider && !providerIdPattern.test(provider))
        throw new InvalidArgumentError('无效的通道 ID');
      const requestId = opts.requestId ?? randomUUID();
      const text = opts.stdin ? await readText(process.stdin) : (opts.text ?? opts.goal);
      console.error('operationId=' + requestId);
      const { receipt } = await client().dispatchMatterSession({
        matterId,
        goal: opts.goal,
        agent: opts.agent,
        cwd: opts.cwd ?? (opts.supervisor ? undefined : process.cwd()),
        text,
        supervisorSessionId: opts.supervisor,
        childRole: opts.role,
        deviceId: opts.device,
        settings: { provider, model, effort, permissionMode },
        pierMcp: opts.mcp,
        acceptanceCriteria: opts.acceptance,
        maxAutoRounds: opts.maxAutoRounds,
        requestId,
      });
      output(receipt);
    },
  );
matterCommand
  .command('assign <matterId> <sessionId>')
  .description('将会话归入事项（主控默认协作，成员默认仅归类）')
  .option('--role <role>', '角色：member 或 coordinator', 'member')
  .option('--mode <mode>', '协作模式：organize（仅归类）或 collaborate（参与协作）')
  .action(
    async (
      matterId: string,
      sessionId: string,
      opts: { role: 'member' | 'coordinator'; mode?: 'organize' | 'collaborate' },
    ) =>
      output(
        await client().assignSessionMatter(matterId, {
          sessionId,
          role: opts.role,
          contextMode: opts.mode,
        }),
      ),
  );
matterCommand
  .command('unassign <sessionId>')
  .description('将会话移出事项，恢复为独立会话')
  .action(async (sessionId: string) => output(await client().unassignSessionMatter(sessionId)));
matterCommand
  .command('memory <matterId>')
  .description('查看或写入事项共享记忆（自动展示父级继承记忆）')
  .option('--set <key>', '写入或更新指定 key 的记忆')
  .option('--title <title>', '记忆标题（配合 --set）')
  .option('--content <text>', '记忆正文（配合 --set）')
  .option('--delete <key>', '删除指定 key 的记忆')
  .action(
    async (
      matterId: string,
      opts: { set?: string; title?: string; content?: string; delete?: string },
    ) => {
      if (opts.delete) return output(await client().deleteMatterMemory(matterId, opts.delete));
      if (opts.set) {
        if (!opts.title || !opts.content) {
          throw new InvalidArgumentError('--set 需要同时提供 --title 和 --content');
        }
        return output(
          await client().upsertMatterMemory(matterId, {
            key: opts.set,
            title: opts.title,
            content: opts.content,
            updatedBy: 'cli',
          }),
        );
      }
      return output(await client().getMatterMemory(matterId));
    },
  );
matterCommand
  .command('delegate <matterId> <supervisorSessionId> <childSessionId>')
  .description('建立递归托管关系（支持多主会话与多层主控托管主控）')
  .requiredOption('--goal <text>', '子任务目标')
  .option('--acceptance <text>', '验收标准')
  .option('--max-auto-rounds <n>', '自动推进轮次上限')
  .action(
    async (
      matterId: string,
      supervisorSessionId: string,
      childSessionId: string,
      opts: { goal: string; acceptance?: string; maxAutoRounds?: string },
    ) =>
      output(
        await client().createDelegation({
          matterId,
          supervisorSessionId,
          childSessionId,
          goal: opts.goal,
          ...(opts.acceptance && { acceptanceCriteria: opts.acceptance }),
          ...(opts.maxAutoRounds !== undefined && { maxAutoRounds: Number(opts.maxAutoRounds) }),
        }),
      ),
  );
matterCommand
  .command('escalate <delegationId>')
  .description('将托管任务升级至工作台「待介入」')
  .requiredOption('--reason <text>', '升级原因')
  .option('--option <text...>', '可选建议方案（可重复传多次）')
  .action(async (delegationId: string, opts: { reason: string; option?: string[] }) =>
    output(
      await client().escalateDelegation(delegationId, {
        reason: opts.reason,
        ...(opts.option?.length && { options: opts.option }),
        raisedBy: 'cli',
        toHuman: true,
      }),
    ),
  );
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
  .description('将内置 ai-pier SKILL.md 原文输出到 stdout（供 Agent 自发现）')
  .action(async () => {
    const content = await readFile(resolveBundledSkillPath(), 'utf8');
    process.stdout.write(content);
  });
skillCommand
  .command('path')
  .description('输出内置 ai-pier SKILL.md 绝对路径')
  .action(() => {
    output({ path: resolveBundledSkillPath() });
  });
skillCommand
  .command('install')
  .description('将 ai-pier Skill 安装到本机 Agent Skill 目录')
  .addOption(
    new Option('--target <target>', '安装目标目录集合')
      .choices(['agents', 'claude', 'codex', 'all'])
      .default('agents'),
  )
  .action(async (opts: { target: 'agents' | 'claude' | 'codex' | 'all' }) => {
    const src = resolveBundledSkillPath();
    const home = process.env.HOME || homedir();
    const targets: string[] =
      opts.target === 'all'
        ? [
            join(home, '.agents/skills/ai-pier/SKILL.md'),
            join(home, '.claude/skills/ai-pier/SKILL.md'),
            join(home, '.codex/skills/ai-pier/SKILL.md'),
          ]
        : [
            join(
              home,
              opts.target === 'claude'
                ? '.claude/skills/ai-pier/SKILL.md'
                : opts.target === 'codex'
                  ? '.codex/skills/ai-pier/SKILL.md'
                  : '.agents/skills/ai-pier/SKILL.md',
            ),
          ];
    for (const dest of targets) {
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(src, dest);
    }
    output({ installed: targets, source: src });
  });
program
  .command('doctor')
  .description('检查连接和来源发现，不输出对话内容')
  .action(async () => {
    const list = await client().list();
    const runtimes = await client().runtimes();
    output({
      url: base,
      runtimes,
      projects: config.roots,
      counts: Object.fromEntries(
        runtimes.map(({ id }) => [id, list.sessions.filter((s) => s.agent === id).length]),
      ),
      issues: list.issues,
      ...(runtimes.length === 0 && {
        hint: '尚未配置运行时扩展，可执行: pier runtime add codex claude agy-app（然后重启服务）',
      }),
    });
    if (list.issues.length) process.exitCode = 1;
  });
try {
  const managingCliExtensions = process.argv[2] === 'extension';
  if (!managingCliExtensions) {
    await loadCliExtensions(config.state, process.env, {
      program,
      client,
      config: Object.freeze({
        port: config.port,
        state: config.state,
        baseUrl: base,
        ...(config.roots && { roots: Object.freeze([...config.roots]) }),
      }),
      output,
    });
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
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exitCode = 1;
}
