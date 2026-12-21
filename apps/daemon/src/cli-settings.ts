import { InvalidArgumentError, type Command } from 'commander';
import type { PierClient } from '@ai-pier/sdk';
import {
  parseWorkspaceDispatchPermissionModeOption,
  workspaceDispatchPermissionModeOptions,
} from './permission-defaults.ts';

export interface SettingsCliContext {
  program: Command;
  client(): Pick<PierClient, 'getWorkspacePermissionDefault' | 'setWorkspacePermissionDefault'>;
  output(value: unknown): void;
  beforeRequest?(): Promise<boolean>;
}

export function registerSettingsCommands(ctx: SettingsCliContext) {
  const { program, client, output, beforeRequest } = ctx;

  const settingsCommand = program
    .command('settings')
    .description('读取或更新工作区级全局设置（例如新建会话默认权限档位）');

  settingsCommand
    .command('get')
    .description('读取当前工作区全局设置与允许的配置项枚举')
    .action(async () => {
      if (await beforeRequest?.()) return;
      const result = await client().getWorkspacePermissionDefault();
      output({
        defaultDispatchPermissionMode: result.defaultDispatchPermissionMode,
        allowedPermissionModes: [...workspaceDispatchPermissionModeOptions],
      });
    });

  settingsCommand
    .command('set')
    .description('更新工作区全局设置（调用 /api/workspace/permission-default）')
    .option(
      '--default-permission-mode <mode>',
      `设置新建会话的全局默认权限档位（可选：${workspaceDispatchPermissionModeOptions.join(' | ')}）`,
    )
    .action(async (opts: { defaultPermissionMode?: string }) => {
      if (await beforeRequest?.()) return;
      if (opts.defaultPermissionMode === undefined) {
        throw new InvalidArgumentError(
          `请至少指定一个设置项，例如 --default-permission-mode <${workspaceDispatchPermissionModeOptions.join('|')}>。`,
        );
      }
      const parsed = parseWorkspaceDispatchPermissionModeOption(opts.defaultPermissionMode);
      if (parsed === undefined) {
        throw new InvalidArgumentError(
          `默认权限档位无效，可选：${workspaceDispatchPermissionModeOptions.join(' / ')}。`,
        );
      }
      const updated = await client().setWorkspacePermissionDefault(parsed ?? 'unset');
      output({
        defaultDispatchPermissionMode: updated.defaultDispatchPermissionMode,
        allowedPermissionModes: [...workspaceDispatchPermissionModeOptions],
      });
    });
}
