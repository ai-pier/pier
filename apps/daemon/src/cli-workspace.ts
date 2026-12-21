import { localNotice, interruptedUpgrade, readUpgrade } from './upgrade-state.ts';
import { stopRuntimeBroker } from './runtime-broker-client.ts';
import { type PluginLoadFailure } from './plugins.ts';
import { execSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { text as readText } from 'node:stream/consumers';
import { InvalidArgumentError } from 'commander';
import open from 'open';
import { createHubStorage } from './storage/factory.ts';
import { hubOrigin } from './device-wire.ts';
import { launchWorkspace } from './launcher.ts';
import {
  ensureBackgroundDaemon,
  isLocalDaemonReachable,
  readLiveDaemonPid,
  stopBackgroundDaemon,
} from './daemon-control.ts';
import { restartBackgroundDaemon } from './daemon-restart.ts';
import {
  detectTailscaleServeOrigin,
  disableTailscaleServe,
  enableTailscaleServe,
  inspectTailscale,
} from './tailscale.ts';

import type { CliContext } from './cli.ts';
import { countOption } from './cli-options.ts';
import { registerSettingsCommands } from './cli-settings.ts';
import {
  parseWorkspaceDispatchPermissionModeOption,
  workspaceDispatchPermissionModeOptions,
} from './permission-defaults.ts';
export async function reportOfflineMaintenance({ config, output }: CliContext) {
  const maintenance = localNotice(config.state);
  if (!maintenance || (await isLocalDaemonReachable(config.port))) return false;
  output({ running: false, maintenance, upgrade: readUpgrade(config.state) });
  process.exitCode = 1;
  return true;
}
export function registerWorkspaceCommands(cli: CliContext) {
  const { program, config, base, client, output, daemonOptions, cliVersion } = cli;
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
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['inherit', 'pipe', 'inherit'],
      }).trim();
    }
    return '';
  }

  program
    .command('upgrade')
    .description('升级 npm 全局 CLI 或切换到指定入口，验证失败自动还原并唤醒旧版')
    .option('--entry <path>', '已准备好的目标 CLI 脚本路径（需指定目标版本）')
    .option('--target-version <version>', '目标版本号，默认 latest')
    .action(async ({ entry, targetVersion }: { entry?: string; targetVersion?: string }) => {
      if (entry && !targetVersion) throw new InvalidArgumentError('--entry 需要 --target-version');
      output(
        await restartBackgroundDaemon(process.argv[1], daemonOptions, {
          entry,
          version: targetVersion ?? 'latest',
        }),
      );
    });
  program
    .command('connect')
    .description('一键后台启动本机 Pier 守护进程并接入汇总中心（不占用当前终端）')
    .option('--hub <origin>', '汇总中心地址（https://... 或本机地址）；省略时仅启动独立后台服务')
    .option('--pair <code>', '使用网页/接口签发的一次性短配对码入网（无浏览器开发机推荐）')
    .option('--invitation <link>', '使用完整的 pier://pair 配对链接入网')
    .option(
      '--token <token>',
      '使用宿主登录/服务 Bearer Token 直接入网（或设置 PIER_ENROLL_TOKEN）',
    )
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
        const daemon =
          opts.restart || interruptedUpgrade(config.state)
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
          maintenance: localNotice(config.state),
          version: cliVersion,
          ...(pid && { pid }),
          port: config.port,
          stateDir: config.state,
        });
        return;
      }
      const local = client();
      const [workspace, runtimes, list, tailscaleOrigin, pluginDiagnostics, runtimeDiagnostics] =
        await Promise.all([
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
          local
            .requestJson<{
              runtimeFailures: Array<{
                module: string;
                id?: string;
                label?: string;
                stage: string;
                code?: string;
                error: string;
                hint: string;
              }>;
            }>('/api/doctor')
            .catch(() => undefined),
        ]);
      const pluginIssues = pluginDiagnostics?.failures ?? [];
      const runtimeFailures = runtimeDiagnostics?.runtimeFailures ?? [];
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
        maintenance: workspace.maintenance,
        devices: workspace.devices,
        runtimes: runtimes.map((r) => ({ id: r.id, label: r.label })),
        sessionCount: list.sessions.length,
        issues: list.issues,
        ...(pluginIssues.length > 0 && { pluginIssues }),
        ...(runtimeFailures.length > 0 && { runtimeFailures }),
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
      async (opts: {
        httpsPort?: number;
        force?: boolean;
        start?: boolean;
        pairCode?: boolean;
      }) => {
        const daemon =
          opts.start !== false
            ? await ensureBackgroundDaemon(process.argv[1], daemonOptions)
            : undefined;
        const exposed = await enableTailscaleServe(config.port, {
          httpsPort: opts.httpsPort,
          force: opts.force,
        });
        let pair:
          | Awaited<ReturnType<ReturnType<typeof client>['createDevicePairCode']>>
          | undefined;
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
    .action(async () => {
      if (!(await reportOfflineMaintenance(cli))) output(await client().devices());
    });
  registerSettingsCommands({
    program,
    client,
    output,
    beforeRequest: () => reportOfflineMaintenance(cli),
  });
  program
    .command('permission-default')
    .description(
      '查看或设置工作区全局默认派发权限档位（full-access / auto / ask / read-only；传 unset 清除）',
    )
    .argument('[mode]', '默认权限档位；省略时仅查看当前值')
    .action(async (mode?: string) => {
      if (await reportOfflineMaintenance(cli)) return;
      if (mode === undefined) {
        output(await client().getWorkspacePermissionDefault());
        return;
      }
      const parsed = parseWorkspaceDispatchPermissionModeOption(mode);
      if (parsed === undefined) {
        throw new InvalidArgumentError(
          `权限档位无效，可选：${workspaceDispatchPermissionModeOptions.join(' / ')}。`,
        );
      }
      output(await client().setWorkspacePermissionDefault(parsed ?? 'unset'));
    });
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
        if (!password)
          throw new Error('此工作区使用已有自定义密码。也可用 pier open 获取授权链接。');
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
}
