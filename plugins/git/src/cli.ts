import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { GitClient } from './client.ts';
import { gitLimits } from './model.ts';

function parseLimit(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > gitLimits.maxLogLimit) {
    throw new PierPluginCliError(
      'invalid_limit',
      `--limit 必须为 1 到 ${gitLimits.maxLogLimit} 之间的整数。`,
      { exitCode: 2 },
    );
  }
  return parsed;
}

export function registerCli(ctx: PierPluginCliContext): void {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new GitClient(ctx.client() as PierClient);

  const gitCommand = program
    .command('git')
    .description('查看 AI Pier 本机或远端会话仓库的 Git 状态、Diff 与提交历史');

  gitCommand
    .command('status <sessionId>')
    .description('查看目标会话所在仓库的分支、暂存区与未暂存变更')
    .action(async (sessionId: string) => {
      output(await client().status(sessionId));
    });

  gitCommand
    .command('diff <sessionId> [file]')
    .description('查看目标会话所在仓库或单文件的 Unified Diff')
    .option('--staged', '查看暂存区（--cached）差异')
    .option('--commit <hash>', '查看指定提交的差异')
    .option('--full', '当 Diff 超过 256 KiB 时按需展开完整内容（上限 2 MiB）')
    .action(
      async (
        sessionId: string,
        file: string | undefined,
        opts: { staged?: boolean; commit?: string; full?: boolean },
      ) => {
        output(
          await client().diff(sessionId, {
            ...(file && { file }),
            ...(opts.staged && { staged: true }),
            ...(opts.commit && { commit: opts.commit }),
            ...(opts.full && { full: true }),
          }),
        );
      },
    );

  gitCommand
    .command('log <sessionId>')
    .description('查看目标会话所在仓库的最近提交记录')
    .option('-n, --limit <count>', '返回提交条数（1-100）', String(gitLimits.defaultCliLogLimit))
    .action(async (sessionId: string, opts: { limit: string }) => {
      const limit = parseLimit(opts.limit);
      output(await client().log(sessionId, { limit }));
    });
}
