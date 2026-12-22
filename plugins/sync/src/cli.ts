import { type Command, Option } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { SyncClient } from './client.ts';
import {
  buildDevicePatch,
  parseAssetKeyArg,
  parseAssetKindArg,
  parseAssetWriteInput,
  parseBoolOption,
  parsePositiveIntOption,
  resolveConflictStrategy,
  syncConflictResolutions,
  type AssetWriteCliOptions,
} from './cli-helpers.ts';
import {
  syncAssetKinds,
  syncDeviceOsList,
  type SyncAssetKind,
  type SyncConflictResolution,
} from './model.ts';

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new SyncClient(ctx.client() as PierClient);

  const syncCmd = program
    .command('sync')
    .enablePositionalOptions()
    .description('跨设备配置与记忆双向同步（Hub 标准源、Dry-run 计划、冲突处理、回滚与 Git 备份）');

  syncCmd
    .command('status')
    .description('查看全局同步状态、纳管资产统计、设备启停状态与备份摘要')
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      output(await client().status());
    });

  syncCmd
    .command('list')
    .description('列出 Hub 标准同步资产与设备状态')
    .addOption(new Option('--kind <kind>', '按资产类型筛选').choices([...syncAssetKinds]))
    .option('--all', '包含已删除资产')
    .option('--devices', '仅查看设备同步矩阵')
    .option('--json', '输出结构化 JSON')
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

  const assetCmd = syncCmd
    .command('asset')
    .description('查看或纳管 Hub 标准同步资产（memory / skill / rule / mcp，严禁明文密钥）');

  assetCmd
    .command('list')
    .description('列出 Hub 标准同步资产')
    .addOption(new Option('--kind <kind>', '按资产类型筛选').choices([...syncAssetKinds]))
    .option('--all', '包含已删除资产')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { kind?: SyncAssetKind; all?: boolean }) => {
      output({
        assets: await client().listAssets({ kind: opts.kind, includeDeleted: !!opts.all }),
      });
    });

  assetCmd
    .command('show <kind> <key>')
    .description('查看单条 Hub 标准同步资产详情及历史版本（GET /api/sync/assets/:kind/:key）')
    .option('--json', '输出结构化 JSON')
    .action(async (rawKind: string, rawKey: string) => {
      const kind = parseAssetKindArg(rawKind);
      const key = parseAssetKeyArg(rawKey);
      output(await client().getAsset(kind, key));
    });

  assetCmd
    .command('create')
    .description(
      '创建或更新一条 Hub 标准同步资产（POST /api/sync/assets，自动执行零密钥与格式校验）',
    )
    .addOption(
      new Option('--kind <kind>', '资产类型').choices([...syncAssetKinds]).makeOptionMandatory(),
    )
    .requiredOption('--key <key>', '资产唯一标识（小写字母/数字及 ._-）')
    .option('--title <title>', '资产标题或说明')
    .option('--content <text>', 'Markdown / SKILL.md 正文内容（适用于 rule/memory/skill）')
    .option('--file <path>', '从本地文件读取正文内容（适用于 rule/memory/skill）')
    .option('--payload-json <json>', '完整载荷 JSON（适用于 mcp 或多文件 skill）')
    .option('--os <csv>', `限定目标系统（逗号分隔：${syncDeviceOsList.join(',')}）`)
    .option('--tags <csv>', '限定设备标签（逗号分隔）')
    .option('--runtimes <csv>', '限定目标运行时（逗号分隔，如 codex,claude,agy）')
    .option('--expected-revision <n>', '可选乐观锁期望版本（新建为 0）')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: AssetWriteCliOptions & { kind: SyncAssetKind; key: string }) => {
      const key = parseAssetKeyArg(opts.key, '--key');
      const parsed = await parseAssetWriteInput(opts.kind, opts);
      output(
        await client().upsertAsset({
          kind: opts.kind,
          key,
          title: parsed.title ?? key,
          payload: parsed.payload,
          scope: parsed.scope ?? {},
          ...(parsed.expectedRevision !== undefined
            ? { expectedRevision: parsed.expectedRevision }
            : {}),
        }),
      );
    });

  assetCmd
    .command('update <kind> <key>')
    .description('更新指定 Hub 标准同步资产（PUT /api/sync/assets/:kind/:key）')
    .option('--title <title>', '资产标题或说明')
    .option('--content <text>', 'Markdown / SKILL.md 正文内容（适用于 rule/memory/skill）')
    .option('--file <path>', '从本地文件读取正文内容（适用于 rule/memory/skill）')
    .option('--payload-json <json>', '完整载荷 JSON（适用于 mcp 或多文件 skill）')
    .option('--os <csv>', `限定目标系统（逗号分隔：${syncDeviceOsList.join(',')}）`)
    .option('--tags <csv>', '限定设备标签（逗号分隔）')
    .option('--runtimes <csv>', '限定目标运行时（逗号分隔，如 codex,claude,agy）')
    .option('--expected-revision <n>', '可选乐观锁期望版本')
    .option('--json', '输出结构化 JSON')
    .action(async (rawKind: string, rawKey: string, opts: AssetWriteCliOptions) => {
      const kind = parseAssetKindArg(rawKind);
      const key = parseAssetKeyArg(rawKey);
      const parsed = await parseAssetWriteInput(kind, opts);
      output(
        await client().updateAsset(kind, key, {
          ...(parsed.title ? { title: parsed.title } : {}),
          payload: parsed.payload,
          ...(parsed.scope ? { scope: parsed.scope } : {}),
          ...(parsed.expectedRevision !== undefined
            ? { expectedRevision: parsed.expectedRevision }
            : {}),
        }),
      );
    });

  assetCmd
    .command('delete <kind> <key>')
    .description('删除（软删）指定 Hub 标准同步资产（DELETE /api/sync/assets/:kind/:key）')
    .option('--json', '输出结构化 JSON')
    .action(async (rawKind: string, rawKey: string) => {
      const kind = parseAssetKindArg(rawKind);
      const key = parseAssetKeyArg(rawKey);
      output(await client().deleteAsset(kind, key));
    });

  const deviceCmd = syncCmd
    .command('device [deviceId]')
    .enablePositionalOptions()
    .description('查看或更新单个设备的同步启停与标签配置（GET/PATCH /api/sync/devices/:id）')
    .option('--enable', '启用该设备的跨设备同步')
    .option('--disable', '停用该设备的跨设备同步（生成计划时自动跳过）')
    .option('--enabled <bool>', '显式设置启用状态（true|false）')
    .option('--tags <csv>', '设置设备同步标签（逗号分隔，传空字符串清空标签）')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        deviceId: string | undefined,
        opts: { enable?: boolean; disable?: boolean; enabled?: string; tags?: string },
      ) => {
        if (!deviceId) {
          throw new PierPluginCliError(
            'invalid_argument',
            '请指定设备 ID，或使用 `pier sync device update <deviceId> ...`。',
            { exitCode: 2, recoverable: true },
          );
        }
        const patch = buildDevicePatch(opts);
        if (Object.keys(patch).length === 0) {
          output(await client().getDevice(deviceId));
          return;
        }
        output(await client().updateDevice(deviceId, patch));
      },
    );

  deviceCmd
    .command('update <deviceId>')
    .description('更新指定设备的同步启停与标签配置（PATCH /api/sync/devices/:id）')
    .option('--enable', '启用该设备的跨设备同步')
    .option('--disable', '停用该设备的跨设备同步（生成计划时自动跳过）')
    .option('--enabled <bool>', '显式设置启用状态（true|false）')
    .option('--tags <csv>', '设置设备同步标签（逗号分隔，传空字符串清空标签）')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        deviceId: string,
        opts: { enable?: boolean; disable?: boolean; enabled?: string; tags?: string },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals() as {
          enable?: boolean;
          disable?: boolean;
          enabled?: string;
          tags?: string;
        };
        const patch = buildDevicePatch({
          enable: opts.enable ?? globals.enable,
          disable: opts.disable ?? globals.disable,
          enabled: opts.enabled ?? globals.enabled,
          tags: opts.tags ?? globals.tags,
        });
        if (Object.keys(patch).length === 0) {
          throw new PierPluginCliError(
            'invalid_argument',
            '请至少指定 --enable、--disable、--enabled 或 --tags 之一。',
            { exitCode: 2, recoverable: true },
          );
        }
        output(await client().updateDevice(deviceId, patch));
      },
    );

  const planCmd = syncCmd
    .command('plan')
    .enablePositionalOptions()
    .description('生成只读 Dry-run 同步差异计划，或查看历史同步计划')
    .option('--device <id...>', '仅针对指定设备生成计划')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { device?: string[] }) => {
      output(await client().createPlan({ ...(opts.device?.length && { deviceIds: opts.device }) }));
    });

  planCmd
    .command('list')
    .description('列出最近的同步计划摘要（GET /api/sync/plans）')
    .option('--json', '输出结构化 JSON')
    .action(async () => {
      output(await client().listPlans());
    });

  planCmd
    .command('show <planId>')
    .description('查看指定同步计划的详细变更项与摘要（GET /api/sync/plans/:id）')
    .option('--json', '输出结构化 JSON')
    .action(async (planId: string) => {
      output(await client().getPlan(planId));
    });

  syncCmd
    .command('apply <planId>')
    .description('确认并应用已生成的同步计划（自动复验版本与文件哈希）')
    .option('--json', '输出结构化 JSON')
    .action(async (planId: string) => {
      output(await client().applyPlan(planId));
    });

  const conflictsCmd = syncCmd
    .command('conflicts')
    .enablePositionalOptions()
    .description('查看或解决同步冲突')
    .option('--all', '包含已解决冲突')
    .option('--resolve <conflictId>', '解决指定冲突 ID')
    .addOption(
      new Option('--resolution <mode>', '冲突解决策略').choices([...syncConflictResolutions]),
    )
    .option('--json', '输出结构化 JSON')
    .action(
      async (opts: { all?: boolean; resolve?: string; resolution?: SyncConflictResolution }) => {
        if (opts.resolve) {
          if (!opts.resolution) {
            throw new PierPluginCliError(
              'invalid_argument',
              `使用 --resolve 时必须指定 --resolution <${syncConflictResolutions.join('|')}>`,
              { exitCode: 2, recoverable: true },
            );
          }
          output(await client().resolveConflict(opts.resolve, opts.resolution));
          return;
        }
        output(await client().listConflicts({ status: opts.all ? undefined : 'open' }));
      },
    );

  conflictsCmd
    .command('resolve <id>')
    .description('按指定策略解决单条同步冲突（POST /api/sync/conflicts/:id/resolve）')
    .addOption(
      new Option('--strategy <mode>', '冲突解决策略').choices([...syncConflictResolutions]),
    )
    .addOption(
      new Option('--resolution <mode>', '冲突解决策略（--strategy 别名）').choices([
        ...syncConflictResolutions,
      ]),
    )
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        id: string,
        opts: { strategy?: SyncConflictResolution; resolution?: SyncConflictResolution },
        cmd: Command,
      ) => {
        const globals = cmd.optsWithGlobals() as { resolution?: SyncConflictResolution };
        const resolution = resolveConflictStrategy({
          strategy: opts.strategy,
          resolution: opts.resolution ?? globals.resolution,
        });
        output(await client().resolveConflict(id, resolution));
      },
    );

  syncCmd
    .command('snapshots')
    .description('列出可回滚的受管文件快照（GET /api/sync/snapshots）')
    .option('--device <deviceId>', '按设备 ID 筛选快照')
    .option('--limit <n>', '最多返回快照条数（1-200）')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { device?: string; limit?: string }) => {
      const limit = opts.limit ? parsePositiveIntOption(opts.limit, '--limit', 200) : undefined;
      output(await client().listSnapshots({ deviceId: opts.device, limit }));
    });

  syncCmd
    .command('rollback [snapshotId]')
    .description('列出可回滚快照或对指定快照执行无损受管回滚')
    .option('--device <deviceId>', '按设备筛选快照')
    .option('--json', '输出结构化 JSON')
    .action(async (snapshotId: string | undefined, opts: { device?: string }) => {
      if (snapshotId) {
        output(await client().rollbackSnapshot(snapshotId));
        return;
      }
      output(await client().listSnapshots({ deviceId: opts.device }));
    });

  syncCmd
    .command('backup-config')
    .description('读取或更新私有 Git 自动备份策略（GET/PUT /api/sync/backup）')
    .option('--remote <url>', '设置私有 Git 远端地址（使用本机 SSH Agent / credential helper）')
    .option('--branch <name>', '设置备份分支名')
    .option('--enable', '启用私有 Git 单向备份')
    .option('--disable', '停用私有 Git 单向备份')
    .option('--auto', '启用应用同步后自动备份')
    .option('--no-auto', '关闭应用同步后自动备份')
    .option('--auto-backup <bool>', '显式设置是否自动备份（true|false）')
    .option('--json', '输出结构化 JSON')
    .action(
      async (opts: {
        remote?: string;
        branch?: string;
        enable?: boolean;
        disable?: boolean;
        auto?: boolean;
        autoBackup?: string;
      }) => {
        if (opts.enable && opts.disable) {
          throw new PierPluginCliError('invalid_argument', '--enable 与 --disable 不能同时指定。');
        }
        if (opts.auto !== undefined && opts.autoBackup !== undefined) {
          throw new PierPluginCliError(
            'invalid_argument',
            '--auto/--no-auto 与 --auto-backup 不能同时指定。',
          );
        }
        const autoBackup =
          opts.autoBackup !== undefined
            ? parseBoolOption(opts.autoBackup, '--auto-backup')
            : opts.auto;
        const hasUpdate =
          opts.remote !== undefined ||
          opts.branch !== undefined ||
          opts.enable ||
          opts.disable ||
          autoBackup !== undefined;
        if (!hasUpdate) {
          output(await client().getBackup());
          return;
        }
        output(
          await client().updateBackup({
            ...(opts.remote !== undefined && { remoteUrl: opts.remote }),
            ...(opts.branch !== undefined && { branch: opts.branch }),
            ...(opts.enable && { enabled: true }),
            ...(opts.disable && { enabled: false }),
            ...(autoBackup !== undefined && { autoBackup }),
          }),
        );
      },
    );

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
    .option('--json', '输出结构化 JSON')
    .action(
      async (opts: {
        remote?: string;
        branch?: string;
        enable?: boolean;
        disable?: boolean;
        auto?: boolean;
        run?: boolean;
      }) => {
        if (opts.enable && opts.disable) {
          throw new PierPluginCliError('invalid_argument', '--enable 与 --disable 不能同时指定。');
        }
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
