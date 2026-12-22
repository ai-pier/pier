import { type Command, InvalidArgumentError, Option } from 'commander';
import type { MattersClient } from './client.ts';
import { matterGrantModes, type MatterGrantMode } from './model.ts';

const MAX_GRANT_TTL_SECONDS = 2_592_000;

function parseGrantTtlSeconds(value: string): number {
  const trimmed = value.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_GRANT_TTL_SECONDS) {
    throw new InvalidArgumentError(`--ttl 必须是 1 到 ${MAX_GRANT_TTL_SECONDS} 之间的整数秒数`);
  }
  return parsed;
}

export function registerGrantCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (data: unknown) => void,
) {
  const grant = matterCommand.command('grant').description('管理事项范围授权令牌（MatterGrant）');

  grant
    .command('list <matterId>')
    .description('列出指定事项下生效中的授权令牌摘要')
    .option('--json', '输出结构化 JSON', false)
    .action(async (matterId: string) => {
      output(await client().listMatterGrants(matterId));
    });

  grant
    .command('add <matterId>')
    .description('为指定事项签发新的授权令牌')
    .addOption(
      new Option('--mode <mode>', '授权模式（read-only 或 collaborate）').choices([
        ...matterGrantModes,
      ]),
    )
    .option('--ttl <seconds>', '有效期秒数（1-2592000，默认 3600）', parseGrantTtlSeconds)
    .option('--subject <text>', '授权对象标识或说明（1-256 字符）')
    .option('--json', '输出结构化 JSON', false)
    .action(
      async (
        matterId: string,
        opts: { mode?: MatterGrantMode; ttl?: number; subject?: string; json?: boolean },
      ) => {
        if (opts.subject !== undefined && (!opts.subject.trim() || opts.subject.length > 256)) {
          throw new InvalidArgumentError('--subject 长度必须为 1 到 256 个字符');
        }
        output(
          await client().issueMatterGrant(matterId, {
            ...(opts.mode !== undefined && { mode: opts.mode }),
            ...(opts.ttl !== undefined && { ttlSeconds: opts.ttl }),
            ...(opts.subject !== undefined && { subject: opts.subject.trim() }),
          }),
        );
      },
    );

  grant
    .command('revoke <matterId> <grantId>')
    .description('吊销指定事项下的授权令牌')
    .option('--json', '输出结构化 JSON', false)
    .action(async (matterId: string, grantId: string) => {
      output(await client().revokeMatterGrant(matterId, grantId));
    });
}
