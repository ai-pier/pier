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
    .description('管理 AI Pier 远端交互式终端会话');

  terminalCommand
    .command('list')
    .description('列出当前用户可见的交互式终端会话')
    .option('--session <sessionId>', '按绑定的 Pier 会话 ID 筛选')
    .option('--running-only', '仅列出仍在运行中的终端会话')
    .action(async (opts: { session?: string; runningOnly?: boolean }) => {
      const terminals = await client().listSessions({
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
