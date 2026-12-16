import type { Command } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { TerminalClient } from './client.ts';

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new TerminalClient(ctx.client() as PierClient);

  const terminalCommand = program
    .command('terminal')
    .description('管理 AI Pier 跨设备远端交互式终端会话');

  terminalCommand
    .command('devices')
    .description('列出可用于启动远端终端的在线设备与插件能力')
    .action(async () => {
      const devices = await client().listDevices();
      output({ devices });
    });

  terminalCommand
    .command('shells')
    .description('查询指定设备可用的交互式 Shell 列表')
    .option('--device <deviceId>', '目标设备 ID（默认本机）')
    .action(async (opts: { device?: string }) => {
      output(await client().listShells({ ...(opts.device && { deviceId: opts.device }) }));
    });

  terminalCommand
    .command('list')
    .description('列出当前用户可见的交互式终端会话')
    .option('--device <deviceId>', '按设备 ID 筛选')
    .option('--session <sessionId>', '按绑定的 Pier 会话 ID 筛选')
    .option('--running-only', '仅列出仍在运行中的终端会话')
    .action(async (opts: { device?: string; session?: string; runningOnly?: boolean }) => {
      const terminals = await client().listSessions({
        ...(opts.device && { deviceId: opts.device }),
        ...(opts.session && { sessionId: opts.session }),
        ...(opts.runningOnly && { includeExited: false }),
      });
      output({ terminals });
    });

  terminalCommand
    .command('close <termId>')
    .description('关闭并彻底回收指定交互式终端会话及其子进程')
    .action(async (termId: string) => {
      output(await client().closeSession(termId));
    });
}
