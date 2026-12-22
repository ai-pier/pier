import { InvalidArgumentError } from 'commander';
import type { CliContext } from './cli-program.ts';

function parseDaysOption(raw: string): number {
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(trimmed)) {
    throw new InvalidArgumentError('--days 必须是 0 到 365 之间的整数');
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 0 || num > 365) {
    throw new InvalidArgumentError('--days 必须在 0 到 365 之间');
  }
  return num;
}

export interface WorkspaceOpsHooks {
  beforeRequest?: () => Promise<boolean>;
}

export function registerWorkspaceOpsCommands(cli: CliContext, hooks: WorkspaceOpsHooks = {}): void {
  const { program, client, output } = cli;

  const devicesCommand = program
    .command('devices')
    .enablePositionalOptions()
    .description('列出工作区设备与连接状态，或重命名/清理离线设备')
    .action(async () => {
      if (await hooks.beforeRequest?.()) return;
      output(await client().devices());
    });

  devicesCommand
    .command('rename <deviceId> <name>')
    .description('重命名已配对设备显示名称（PATCH /api/devices/:id）')
    .option('--json', '以 JSON 格式输出')
    .action(async (deviceId: string, name: string, opts: { json?: boolean }) => {
      if (await hooks.beforeRequest?.()) return;
      const trimmedId = deviceId.trim();
      const trimmedName = name.trim();
      if (!trimmedId) throw new InvalidArgumentError('<deviceId> 不能为空');
      if (!trimmedName || trimmedName.length > 128) {
        throw new InvalidArgumentError('<name> 不能为空且最多 128 个字符');
      }
      const result = await client().renameDevice(trimmedId, trimmedName);
      if (opts.json) output(result);
      else console.log(`Renamed device ${result.id} to "${result.name}".`);
    });

  devicesCommand
    .command('prune-offline')
    .description('清理离线超过指定天数的已配对设备（DELETE /api/devices/offline）')
    .option('--days <n>', '离线天数阈值（0 至 365，默认 7）', parseDaysOption)
    .option('--yes', '确认执行破坏性清理操作')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { days?: number; yes?: boolean; json?: boolean }) => {
      if (!opts.yes) {
        throw new InvalidArgumentError(
          '清理离线设备属于破坏性操作，请传入 --yes 确认执行（可配合 --days <0..365> 指定阈值，默认 7 天）。',
        );
      }
      if (await hooks.beforeRequest?.()) return;
      const maxAgeDays = opts.days ?? 7;
      const result = await client().pruneOfflineDevices(maxAgeDays);
      if (opts.json) output(result);
      else if (result.removed.length === 0) {
        console.log(`No offline devices older than ${maxAgeDays} day(s) were removed.`);
      } else {
        console.log(
          `Removed ${result.removed.length} offline device(s): ${result.removed.join(', ')}`,
        );
      }
    });

  program
    .command('restart')
    .description('触发受管工作区守护进程安全自重启（POST /api/workspace/restart）')
    .option('--yes', '确认重启工作区守护进程')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { yes?: boolean; json?: boolean }) => {
      if (!opts.yes) {
        throw new InvalidArgumentError(
          '重启工作区守护进程将短暂中断活跃连接，请传入 --yes 确认执行。',
        );
      }
      if (await hooks.beforeRequest?.()) return;
      const result = await client().requestJson<{
        restarting: boolean;
        expectedReturnSec: number;
      }>('/api/workspace/restart', {
        method: 'POST',
      });
      if (opts.json) output(result);
      else
        console.log(
          `Workspace daemon restart initiated (expected return in ~${result.expectedReturnSec}s).`,
        );
    });
}
