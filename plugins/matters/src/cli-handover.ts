import type { Command } from 'commander';
import type { MattersClient } from './client.ts';

export function registerHandoverCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (data: unknown) => void,
) {
  matterCommand
    .command('handover <matterId>')
    .description('一键原子交接事项主控权，并批量改绑未完结托管单与推送交接卡')
    .requiredOption('--to <sessionId>', '接任主控的目标会话 ID')
    .option('--from <sessionId>', '可选原主控会话 ID（省略时自动降级除目标外的全部现有主控）')
    .option('--note <text>', '可选交接备注，将写入发给新主控的交接卡')
    .option('--ask-brief', '通知旧主控停手时附带提醒：将未沉淀结论补记到共享记忆', false)
    .option('--no-notify', '跳过向新旧主控发送系统交接通知与交接卡')
    .option('--request-id <uuid>', '可选请求标识')
    .action(
      async (
        matterId: string,
        opts: {
          to: string;
          from?: string;
          note?: string;
          askBrief?: boolean;
          notify?: boolean;
          requestId?: string;
        },
      ) =>
        output(
          await client().handoverCoordinator(matterId, {
            toSessionId: opts.to,
            ...(opts.from !== undefined && { fromSessionId: opts.from }),
            ...(opts.note !== undefined && { note: opts.note }),
            ...(opts.notify === false && { notify: false }),
            ...(opts.askBrief && { askBrief: true }),
            ...(opts.requestId !== undefined && { requestId: opts.requestId }),
          }),
        ),
    );
}
