import { InvalidArgumentError } from 'commander';
import {
  stripQueuedMessagePreview,
  type QueuedMessage,
  type SendQueuedMessageNowResult,
  type SessionQueueListResult,
} from '@ai-pier/core';
import type { CliContext } from './cli.ts';

function formatSender(item: QueuedMessage): string {
  const sender = item.sender;
  if (!sender) return item.source === 'native' ? 'native' : 'unknown';
  switch (sender.kind) {
    case 'user':
      return sender.label ? `user(${sender.label})` : 'user';
    case 'agent': {
      const target = sender.label || sender.sessionId || 'agent';
      const device = sender.deviceName ? `@${sender.deviceName}` : '';
      return `agent(${target}${device})`;
    }
    case 'cron':
      return sender.label ? `cron(${sender.label})` : 'cron';
    case 'plugin':
      return sender.label ? `plugin(${sender.label})` : 'plugin';
    case 'system':
      return sender.label ? `system(${sender.label})` : 'system';
  }
}

function formatQueueText(result: SessionQueueListResult): string {
  if (result.items.length === 0) {
    return `No queued messages for session ${result.sessionId}.`;
  }
  const lines = [`Queued messages (${result.items.length}) for ${result.sessionId}:`];
  result.items.forEach((item, index) => {
    const preview = stripQueuedMessagePreview(item.text);
    const body = preview.text
      ? preview.text.replace(/\s+/g, ' ').slice(0, 120)
      : item.hasImages
        ? '[image]'
        : '[message]';
    const time = item.enqueuedAt ? ` @ ${item.enqueuedAt}` : '';
    const flags: string[] = [];
    if (item.source) flags.push(item.source);
    if (item.cancellable) flags.push('cancellable');
    if (item.hasImages) flags.push('images');
    const mentions = item.mentionCount ?? preview.mentionCount;
    if (mentions > 0) flags.push(`@${mentions}`);
    const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
    lines.push(`  #${index + 1} ${item.id} | ${formatSender(item)}${time}${flagStr}`);
    lines.push(`     ${body}`);
  });
  return lines.join('\n');
}

function formatSendNowText(result: SendQueuedMessageNowResult): string {
  if (result.mode === 'steered') {
    return `Steered queued message ${result.queuedId} into active turn on ${result.sessionId}`;
  }
  if (result.mode === 'interrupt_and_dispatch') {
    return `Interrupted turn ${result.interruptedTurnId ?? ''} and prioritized ${result.queuedId} on ${result.sessionId}`.trim();
  }
  return `Dispatched queued message ${result.queuedId} on ${result.sessionId}`;
}

export function registerQueueCommands(cli: CliContext): void {
  const { program, client, output } = cli;

  const queueCmd = program
    .command('queue [session]')
    .description('查看指定会话的待发送消息队列，或取消尚未发出的排队消息')
    .option('--json', '以 JSON 格式输出')
    .action(async (sessionId: string | undefined, opts: { json?: boolean }) => {
      const target = sessionId?.trim();
      if (!target) {
        throw new InvalidArgumentError(
          '请传入会话 ID（如 pier queue <session>），或使用 pier queue cancel <session> <queuedId>',
        );
      }
      const result = await client().sessionQueue(target);
      if (opts.json) output(result);
      else console.log(formatQueueText(result));
    });

  queueCmd
    .command('cancel <session> <queuedId>')
    .description('取消指定会话中尚未发出的排队消息')
    .option('--json', '以 JSON 格式输出')
    .action(async (sessionId: string, queuedId: string, opts: { json?: boolean }) => {
      const targetSession = sessionId.trim();
      const targetQueuedId = queuedId.trim();
      if (!targetSession) throw new InvalidArgumentError('<session> 不能为空');
      if (!targetQueuedId) throw new InvalidArgumentError('<queuedId> 不能为空');
      const result = await client().cancelQueuedMessage(targetSession, targetQueuedId);
      if (opts.json) output(result);
      else console.log(`Cancelled queued message ${result.queuedId} on ${result.sessionId}`);
    });

  queueCmd
    .command('send-now <session> <queuedId>')
    .description('立即发送指定会话中尚未发出的排队消息')
    .option('--json', '以 JSON 格式输出')
    .action(async (sessionId: string, queuedId: string, opts: { json?: boolean }) => {
      const targetSession = sessionId.trim();
      const targetQueuedId = queuedId.trim();
      if (!targetSession) throw new InvalidArgumentError('<session> 不能为空');
      if (!targetQueuedId) throw new InvalidArgumentError('<queuedId> 不能为空');
      const result = await client().sendQueuedMessageNow(targetSession, targetQueuedId);
      if (opts.json) output(result);
      else console.log(formatSendNowText(result));
    });
}
