import { randomBytes } from 'node:crypto';
import { InvalidArgumentError, Option } from 'commander';
import {
  sessionWaitTargets,
  shareModes,
  type SessionWaitUntil,
  type ShareMode,
} from '@ai-pier/core';

import type { CliContext } from './cli.ts';
import { countOption } from './cli-options.ts';
export function registerSharingCommands(cli: CliContext) {
  const { program, base, client, output } = cli;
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
    .action(
      async (sessionId: string, opts: { mode: ShareMode; ttl?: number; subject?: string }) => {
        output(
          await client().issueSessionGrant(sessionId, {
            mode: opts.mode,
            ...(opts.ttl !== undefined && { ttlSeconds: opts.ttl }),
            ...(opts.subject && { subject: opts.subject }),
          }),
        );
      },
    );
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
}
