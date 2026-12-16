import { Option, type Command } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { NotifyClient } from './client.ts';

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new NotifyClient(ctx.client() as PierClient);

  const notifyCommand = program
    .command('notify')
    .description('管理 AI Pier 主动触达通知通道（Web Push 与飞书长连接）');

  notifyCommand
    .command('status')
    .description('查看当前用户的通知偏好、Web Push 订阅与飞书绑定状态')
    .action(async () => {
      output(await client().status());
    });

  notifyCommand
    .command('test')
    .description('向已配置的通知通道发送测试消息')
    .addOption(
      new Option('--channel <channel>', '指定通道：all | web-push | feishu')
        .choices(['all', 'web-push', 'feishu'])
        .default('all'),
    )
    .option('--session <sessionId>', '可选关联会话 ID，用于验证点击跳转或话题续聊')
    .action(async (opts: { channel: 'all' | 'web-push' | 'feishu'; session?: string }) => {
      output(
        await client().sendTest({
          channel: opts.channel,
          ...(opts.session ? { sessionId: opts.session } : {}),
        }),
      );
    });

  notifyCommand
    .command('pair')
    .description('生成一次性飞书绑定配对码，发给飞书机器人完成账号绑定')
    .action(async () => {
      output(await client().createFeishuPairCode());
    });

  notifyCommand
    .command('unpair')
    .description('解除当前用户的飞书账号绑定')
    .action(async () => {
      output(await client().unbindFeishu());
    });
}
