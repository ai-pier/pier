import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { FilesClient } from './client.ts';
import { filesLimits, type FileSearchMode } from './model.ts';

function parseBoundedInt(raw: string, name: string, min: number, max: number): number {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || String(value) !== raw.trim() || value < min || value > max) {
    throw new PierPluginCliError(
      'invalid_option',
      `参数 --${name} 必须是 ${min} 到 ${max} 之间的整数。`,
      { exitCode: 2, recoverable: true },
    );
  }
  return value;
}

export function registerCli(ctx: PierPluginCliContext): void {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new FilesClient(ctx.client() as PierClient);

  const filesCommand = program
    .command('files')
    .description('浏览、读取与搜索本地及远端设备上的会话工作区文件');

  filesCommand
    .command('tree <sessionId> [relPath]')
    .description('列出会话工作区目录树（纯 JSON 输出）')
    .option('--depth <n>', `递归深度（1-${filesLimits.maxTreeDepth}，默认 2）`, '2')
    .option('--max-entries <n>', `单目录返回上限（1-${filesLimits.maxEntriesCeiling}）`)
    .action(
      async (
        sessionId: string,
        relPath: string | undefined,
        opts: { depth?: string; maxEntries?: string },
      ) => {
        const depth = opts.depth
          ? parseBoundedInt(opts.depth, 'depth', 1, filesLimits.maxTreeDepth)
          : 2;
        const maxEntries = opts.maxEntries
          ? parseBoundedInt(opts.maxEntries, 'max-entries', 1, filesLimits.maxEntriesCeiling)
          : undefined;
        output(
          await client().tree({
            sessionId,
            ...(relPath !== undefined && { path: relPath }),
            depth,
            ...(maxEntries !== undefined && { maxEntries }),
          }),
        );
      },
    );

  filesCommand
    .command('read <sessionId> <relPath>')
    .description('读取会话工作区内的文本文件内容或二进制元数据（纯 JSON 输出）')
    .action(async (sessionId: string, relPath: string) => {
      output(await client().read({ sessionId, path: relPath }));
    });

  filesCommand
    .command('stat <sessionId> <relPath>')
    .description('查看会话工作区内文件或目录的元数据（纯 JSON 输出）')
    .action(async (sessionId: string, relPath: string) => {
      output(await client().stat({ sessionId, path: relPath }));
    });

  filesCommand
    .command('search <sessionId> <query>')
    .description('按文件名或文本片段搜索会话工作区文件（纯 JSON 输出）')
    .option('--mode <mode>', '搜索模式：name | content | all', 'all')
    .option('--limit <n>', `最多返回条数（1-${filesLimits.maxSearchLimit}，默认 50）`, '50')
    .option('--path <relPath>', '限定在指定子目录内搜索')
    .action(
      async (
        sessionId: string,
        query: string,
        opts: { mode?: string; limit?: string; path?: string },
      ) => {
        const rawMode = (opts.mode ?? 'all').trim();
        if (rawMode !== 'name' && rawMode !== 'content' && rawMode !== 'all') {
          throw new PierPluginCliError(
            'invalid_option',
            '参数 --mode 仅支持 name、content 或 all。',
            { exitCode: 2, recoverable: true },
          );
        }
        const limit = opts.limit
          ? parseBoundedInt(opts.limit, 'limit', 1, filesLimits.maxSearchLimit)
          : filesLimits.defaultSearchLimit;
        output(
          await client().search({
            sessionId,
            query,
            mode: rawMode as FileSearchMode,
            limit,
            ...(opts.path !== undefined && { path: opts.path }),
          }),
        );
      },
    );
}
