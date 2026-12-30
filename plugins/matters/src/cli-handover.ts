import { readFileSync } from 'node:fs';
import { distillInput } from './tools-handover.ts';
import { type Command, InvalidArgumentError } from 'commander';
import type { MattersClient } from './client.ts';
import { handoverLimits } from './handover-types.ts';

function parseMaxCardChars(value: string): number {
  const trimmed = value.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (
    !Number.isInteger(parsed) ||
    parsed < handoverLimits.minCardMaxChars ||
    parsed > handoverLimits.maxCardMaxChars
  ) {
    throw new InvalidArgumentError(
      `--max-card-chars 必须是 ${handoverLimits.minCardMaxChars} 到 ${handoverLimits.maxCardMaxChars} 的整数`,
    );
  }
  return parsed;
}

export function registerHandoverCli(
  matterCommand: Command,
  client: () => MattersClient,
  output: (data: unknown) => void,
) {
  matterCommand
    .command('progress <matterId>')
    .description('检查交接后的进度变化和待核实项')
    .action(async (matterId: string) => output(await client().progress(matterId)));
  matterCommand
    .command('distill-submit <matterId>')
    .description('提交本次退休精馏的核实结果')
    .requiredOption('--input <path>', '结果 JSON 文件，- 为标准输入')
    .action(async (matterId: string, opts: { input: string }) => {
      const result = distillInput.parse(
        JSON.parse(readFileSync(opts.input === '-' ? 0 : opts.input, 'utf8')),
      );
      if (result.matterId !== matterId) throw new Error('精馏目标事项不匹配。');
      output(await client().submitDistillation(result));
    });
  matterCommand
    .command('handover <matterId>')
    .description('一键原子交接事项主控权，并批量改绑未完结托管单与推送富上下文交接卡')
    .requiredOption('--to <sessionId>', '接任主控的目标会话 ID')
    .option('--from <sessionId>', '可选原主控会话 ID（省略时自动降级除目标外的全部现有主控）')
    .option('--note <text>', '可选交接备注，将写入发给新主控的交接卡')
    .option('--decision <text...>', '可选待拍板决策项（可重复传多次）')
    .option('--artifact <text...>', '可选活跃产物路径/说明（可重复传多次）')
    .option('--worktree <text...>', '可选活跃工作树/分支摘要（可重复传多次）')
    .option('--max-card-chars <n>', '可选交接卡总字符预算上限（800-12000）', parseMaxCardChars)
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
          decision?: string[];
          artifact?: string[];
          worktree?: string[];
          maxCardChars?: number;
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
            ...(opts.decision?.length && { openDecisions: opts.decision }),
            ...(opts.artifact?.length && { activeArtifacts: opts.artifact }),
            ...(opts.worktree?.length && { worktrees: opts.worktree }),
            ...(opts.maxCardChars !== undefined && { maxCardChars: opts.maxCardChars }),
            ...(opts.notify === false && { notify: false }),
            ...(opts.askBrief && { askBrief: true }),
            ...(opts.requestId !== undefined && { requestId: opts.requestId }),
          }),
        ),
    );
}
