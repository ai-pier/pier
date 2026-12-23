import { readFileSync } from 'node:fs';
import { type Command, InvalidArgumentError, Option } from 'commander';
import type { PierClient } from '@ai-pier/sdk';
import { GlobalMemoryClient } from './global-memory-client.ts';
import { globalMemoryAudiences, type GlobalMemoryAudience } from './global-memory-model.ts';

function readContent(opts: { content?: string; contentFile?: string }): string {
  if (opts.content !== undefined && opts.contentFile !== undefined) {
    throw new InvalidArgumentError('--content 与 --content-file 不能同时指定。');
  }
  if (opts.contentFile) {
    return readFileSync(opts.contentFile, 'utf8');
  }
  if (opts.content !== undefined) {
    return opts.content;
  }
  throw new InvalidArgumentError('请提供 --content <markdown> 或 --content-file <path>。');
}

export function registerGlobalMemoryCli(
  matterCommand: Command,
  getClient: () => PierClient,
  output: (value: unknown) => void,
): void {
  const gmClient = () => new GlobalMemoryClient(getClient());

  const cmd = matterCommand
    .command('global-memory')
    .description('管理跨所有事项生效的工作区全局公共记忆（下一轮对话自动增量同步给主控）');

  cmd
    .command('list')
    .description('列出当前生效的全局公共记忆及各活跃主控的同步状态')
    .addOption(new Option('--audience <scope>', '按受众筛选').choices([...globalMemoryAudiences]))
    .option('--include-deleted', '包含已废止的墓碑条目')
    .option('--json', '输出结构化 JSON', false)
    .action(async (opts: { audience?: GlobalMemoryAudience; includeDeleted?: boolean }) => {
      output(
        await gmClient().list({
          ...(opts.audience && { audience: opts.audience }),
          ...(opts.includeDeleted && { includeDeleted: true }),
        }),
      );
    });

  cmd
    .command('get <key>')
    .description('读取指定 key 的全局公共记忆全文')
    .option('--include-deleted', '允许读取已废止的墓碑条目')
    .option('--json', '输出结构化 JSON', false)
    .action(async (key: string, opts: { includeDeleted?: boolean }) => {
      output(
        await gmClient().get(key, {
          ...(opts.includeDeleted && { includeDeleted: true }),
        }),
      );
    });

  cmd
    .command('set <key>')
    .description('写入或更新全局公共记忆（递增全局版本号，其他主控下一轮无感同步）')
    .requiredOption('--title <title>', '记忆/公约标题')
    .option('--content <markdown>', 'Markdown 正文')
    .option('--content-file <path>', '从本地文件读取 Markdown 正文')
    .option('--summary <text>', '1–2 句精炼摘要（省略时自动截取首行）')
    .addOption(
      new Option('--audience <scope>', '生效受众（默认 coordinators）')
        .choices([...globalMemoryAudiences])
        .default('coordinators'),
    )
    .option('--updated-by <actor>', '可选更新者标识')
    .option('--notify-running', '紧急变更：立即轻提示当前运行中的匹配主控（不唤醒空闲会话）')
    .option('--urgent', '等同于 --notify-running')
    .option('--json', '输出结构化 JSON', false)
    .action(
      async (
        key: string,
        opts: {
          title: string;
          content?: string;
          contentFile?: string;
          summary?: string;
          audience?: GlobalMemoryAudience;
          updatedBy?: string;
          notifyRunning?: boolean;
          urgent?: boolean;
        },
      ) => {
        const content = readContent(opts);
        output(
          await gmClient().upsert(key, {
            title: opts.title,
            content,
            ...(opts.summary !== undefined && { summary: opts.summary }),
            ...(opts.audience && { audience: opts.audience }),
            ...(opts.updatedBy && { updatedBy: opts.updatedBy }),
            ...((opts.notifyRunning || opts.urgent) && { notifyRunning: true }),
          }),
        );
      },
    );

  cmd
    .command('delete <key>')
    .description('废止全局公共记忆（写入删除墓碑，下一轮告知主控停止沿用）')
    .option('--notify-running', '立即向运行中的匹配主控发送废止轻提示')
    .option('--urgent', '等同于 --notify-running')
    .option('--json', '输出结构化 JSON', false)
    .action(async (key: string, opts: { notifyRunning?: boolean; urgent?: boolean }) => {
      output(
        await gmClient().remove(key, {
          ...((opts.notifyRunning || opts.urgent) && { notifyRunning: true }),
        }),
      );
    });
}
