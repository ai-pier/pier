import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { text as readText } from 'node:stream/consumers';
import { InvalidArgumentError } from 'commander';
import { hubOrigin } from './hub-origin.ts';
import { isLocalDaemonReachable } from './daemon-probe.ts';

import type { CliContext } from './cli.ts';
import { countOption } from './cli-options.ts';
import { registerExposeAndPairingCommands } from './cli-expose.ts';
import { registerSettingsCommands } from './cli-settings.ts';
import { registerStatusCommand } from './cli-status.ts';
import {
  buildPairUplinkInput,
  parseUplinkAccessOption,
  registerUplinkCommands,
} from './cli-uplink.ts';
import { registerWorkspaceOpsCommands } from './cli-workspace-ops.ts';
import {
  parseWorkspaceDispatchPermissionModeOption,
  workspaceDispatchPermissionModeOptions,
} from './permission-defaults.ts';

async function readLocalMaintenanceNotice(stateDir: string) {
  if (!existsSync(join(stateDir, 'upgrade-state.json'))) return undefined;
  const { localNotice } = await import('./upgrade-state.ts');
  return localNotice(stateDir);
}

async function readInterruptedUpgrade(stateDir: string) {
  if (!existsSync(join(stateDir, 'upgrade-state.json'))) return undefined;
  const { interruptedUpgrade } = await import('./upgrade-state.ts');
  return interruptedUpgrade(stateDir);
}

export async function reportOfflineMaintenance({ config, output }: CliContext) {
  const maintenance = await readLocalMaintenanceNotice(config.state);
  if (!maintenance || (await isLocalDaemonReachable(config.port))) return false;
  const { readUpgrade } = await import('./upgrade-state.ts');
  output({ running: false, maintenance, upgrade: readUpgrade(config.state) });
  process.exitCode = 1;
  return true;
}

export function registerWorkspaceCommands(cli: CliContext) {
  const { program, config, base, client, output, daemonOptions } = cli;
  program
    .command('start')
    .description('启动工作区，首次可粘贴设备配对链接')
    .option('--no-open', '启动后不打开浏览器')
    .action(async (opts) => {
      const { launchWorkspace } = await import('./launcher.ts');
      return launchWorkspace(process.argv[1], opts.open ? () => openWorkspace({}) : undefined);
    });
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
      const { restartBackgroundDaemon } = await import('./daemon-restart.ts');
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
    .option('--console-url <url>', '可选汇总中心控制台页面 URL')
    .option('--keep-local-hub', '保留本地个人 Hub 角色，以中心化上行上报（Uplink）方式接入', false)
    .option(
      '--access <level>',
      '配合 --keep-local-hub 指定上行限制档位：catalog_only | read_only_fork | coordinator_inbox | full',
      parseUplinkAccessOption,
    )
    .option(
      '--allow-session <id>',
      '配合 --keep-local-hub 仅允许暴露的本机会话 ID 白名单（可重复）',
      (value: string, prev: string[] = []) => [...prev, value],
    )
    .option(
      '--disallow-tool <name>',
      '配合 --keep-local-hub 经此通道发往对外主控时默认禁用的工具名（可重复）',
      (value: string, prev: string[] = []) => [...prev, value],
    )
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
        consoleUrl?: string;
        keepLocalHub?: boolean;
        access?: import('@ai-pier/core').UplinkAccessLevel;
        allowSession?: string[];
        disallowTool?: string[];
        waitOnline?: number;
        restart?: boolean;
      }) => {
        const shouldRestart = opts.restart || Boolean(await readInterruptedUpgrade(config.state));
        const daemon = shouldRestart
          ? await (
              await import('./daemon-restart.ts')
            ).restartBackgroundDaemon(process.argv[1], daemonOptions)
          : await (
              await import('./daemon-control.ts')
            ).ensureBackgroundDaemon(process.argv[1], daemonOptions);
        const local = client();
        if (opts.keepLocalHub) {
          const authToken = opts.invitation || opts.pair ? undefined : resolveAuthToken(opts);
          const payload = buildPairUplinkInput({
            hub: opts.hub,
            pair: opts.pair,
            invitation: opts.invitation,
            ...(authToken && { token: authToken }),
            pin: opts.pin,
            name: opts.name,
            consoleUrl: opts.consoleUrl,
            access: opts.access,
            allowSession: opts.allowSession,
            disallowTool: opts.disallowTool,
          });
          let uplink = await local.pairUplink(payload);
          const deadline = Date.now() + (opts.waitOnline ?? 10) * 1000;
          while (
            Date.now() < deadline &&
            uplink.connection !== 'connected' &&
            uplink.connection !== 'revoked'
          ) {
            await delay(150);
            const all = await local.listUplinks();
            const found = all.find((item) => item.id === uplink.id);
            if (found) uplink = found;
          }
          const workspace = await local.devices();
          output({
            daemon: { running: true, ...daemon },
            uplink,
            workspace,
          });
          return;
        }
        let enrollment: object | undefined;
        if (opts.invitation) {
          enrollment = await local.registerDevice(opts.invitation.trim());
        } else if (opts.hub && opts.pair) {
          enrollment = await local.pairDeviceWithCode({
            origin: opts.hub,
            code: opts.pair.trim(),
            ...(opts.pin && { pin: opts.pin }),
            ...(opts.name && { name: opts.name }),
            ...(opts.consoleUrl && { consoleUrl: opts.consoleUrl }),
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
            ...(opts.consoleUrl && { consoleUrl: opts.consoleUrl }),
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
  registerStatusCommand(cli);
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
      const stopped = opts.stop
        ? await (await import('./daemon-control.ts')).stopBackgroundDaemon(config.state, disconnect)
        : undefined;
      if (!opts.stop) await disconnect();
      const runtimes = opts.stopRuntimes
        ? await (
            await import('./runtime-broker-client.ts')
          ).stopRuntimeBroker(config.state, { force: true })
        : undefined;
      output({
        ok: true,
        disconnected: left,
        ...(stopped && { daemonStopped: stopped.stopped, pid: stopped.pid }),
        ...(runtimes && { runtimesStopped: runtimes.stopped }),
      });
    });
  registerExposeAndPairingCommands(cli);
  registerUplinkCommands(cli);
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
  registerWorkspaceOpsCommands(cli, {
    beforeRequest: () => reportOfflineMaintenance(cli),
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
    .command('password')
    .description('显示本机自动生成的工作区密码')
    .action(async () => {
      const { createHubStorage } = await import('./storage/factory.ts');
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
    const { createHubStorage } = await import('./storage/factory.ts');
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
          const { detectTailscaleServeOrigin } = await import('./tailscale.ts');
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
    const { formatBrowserFallbackHint, formatSshPortForwardHint, isSshSession, openUrlInBrowser } =
      await import('./browser-open.ts');
    if (opts.print) {
      console.log(targetUrl);
      if (redirectedToHub) {
        console.error('当前设备为采集节点，已直接指向主汇总中心（如需节点本机运维页请加 --local）');
      } else if (isLoopback && isSshSession(process.env)) {
        console.error(formatSshPortForwardHint(config.port));
      }
      return;
    }
    const launch = await openUrlInBrowser(targetUrl, {
      platform: process.platform,
      env: process.env,
    });
    if (!launch.opened) {
      console.log(targetUrl);
      if (redirectedToHub) {
        console.error('当前设备为采集节点，已直接指向主汇总中心（如需节点本机运维页请加 --local）');
      }
      console.error(formatBrowserFallbackHint(launch, { port: config.port, isLoopback }));
      return;
    }
    if (redirectedToHub) {
      console.error('当前设备为采集节点，已直接指向主汇总中心（如需节点本机运维页请加 --local）');
    }
  }
}
