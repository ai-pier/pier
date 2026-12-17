import { type Command, Option } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { SyncClient } from './client.ts';
import { syncAssetKinds, type SyncAssetKind, type SyncConflictResolution } from './model.ts';

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new SyncClient(ctx.client() as PierClient);

  const syncCmd = program
    .command('sync')
    .description('跨设备配置与记忆双向同步（Hub 标准源、Dry-run 计划、冲突处理、回滚与 Git 备份）');

  syncCmd
    .command('list')
    .description('列出 Hub 标准同步资产与设备状态')
    .addOption(new Option('--kind <kind>', '按资产类型筛选').choices([...syncAssetKinds]))
    .option('--all', '包含已删除资产')
    .option('--devices', '仅查看设备同步矩阵')
    .action(async (opts: { kind?: SyncAssetKind; all?: boolean; devices?: boolean }) => {
      if (opts.devices) {
        output(await client().listDevices({ probe: true }));
        return;
      }
      const [assets, devices] = await Promise.all([
        client().listAssets({ kind: opts.kind, includeDeleted: !!opts.all }),
        client().listDevices(),
      ]);
      output({ assets, devices: devices.devices });
    });

  syncCmd
    .command('plan')
    .description('生成只读 Dry-run 同步差异计划')
    .option('--device <id...>', '仅针对指定设备生成计划')
    .action(async (opts: { device?: string[] }) => {
      output(await client().createPlan({ ...(opts.device?.length && { deviceIds: opts.device }) }));
    });

  syncCmd
    .command('apply <planId>')
    .description('确认并应用已生成的同步计划（自动复验版本与文件哈希）')
    .action(async (planId: string) => {
      output(await client().applyPlan(planId));
    });

  syncCmd
    .command('conflicts')
    .description('查看或解决同步冲突')
    .option('--all', '包含已解决冲突')
    .option('--resolve <conflictId>', '解决指定冲突 ID')
    .addOption(
      new Option('--resolution <mode>', '冲突解决策略').choices([
        'keep_hub',
        'keep_device',
        'adopt_device',
        'dismiss',
      ]),
    )
    .action(
      async (opts: { all?: boolean; resolve?: string; resolution?: SyncConflictResolution }) => {
        if (opts.resolve) {
          if (!opts.resolution) {
            throw new Error(
              '使用 --resolve 时必须指定 --resolution <keep_hub|keep_device|adopt_device|dismiss>',
            );
          }
          output(await client().resolveConflict(opts.resolve, opts.resolution));
          return;
        }
        output(await client().listConflicts({ status: opts.all ? undefined : 'open' }));
      },
    );

  syncCmd
    .command('rollback [snapshotId]')
    .description('列出可回滚快照或对指定快照执行无损受管回滚')
    .option('--device <deviceId>', '按设备筛选快照')
    .action(async (snapshotId: string | undefined, opts: { device?: string }) => {
      if (snapshotId) {
        output(await client().rollbackSnapshot(snapshotId));
        return;
      }
      output(await client().listSnapshots({ deviceId: opts.device }));
    });

  syncCmd
    .command('backup')
    .description('查看、配置或立即触发私有 Git 单向备份')
    .option('--remote <url>', '设置私有 Git 远端地址（使用本机 SSH Agent / credential helper）')
    .option('--branch <name>', '设置备份分支名')
    .option('--enable', '启用私有 Git 单向备份')
    .option('--disable', '停用私有 Git 单向备份')
    .option('--auto', '启用应用同步后自动备份')
    .option('--no-auto', '关闭应用同步后自动备份')
    .option('--run', '立即执行一次单向导出与推送')
    .action(
      async (opts: {
        remote?: string;
        branch?: string;
        enable?: boolean;
        disable?: boolean;
        auto?: boolean;
        run?: boolean;
      }) => {
        const hasUpdate =
          opts.remote !== undefined ||
          opts.branch !== undefined ||
          opts.enable ||
          opts.disable ||
          opts.auto !== undefined;
        if (hasUpdate) {
          const updated = await client().updateBackup({
            ...(opts.remote !== undefined && { remoteUrl: opts.remote }),
            ...(opts.branch !== undefined && { branch: opts.branch }),
            ...(opts.enable && { enabled: true }),
            ...(opts.disable && { enabled: false }),
            ...(opts.auto !== undefined && { autoBackup: opts.auto }),
          });
          if (!opts.run) {
            output(updated);
            return;
          }
        }
        if (opts.run) {
          output(await client().runBackup());
          return;
        }
        output(await client().getBackup());
      },
    );
}
