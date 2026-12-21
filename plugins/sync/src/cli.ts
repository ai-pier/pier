import { readFile } from 'node:fs/promises';
import { type Command, Option } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { SyncClient } from './client.ts';
import {
  deviceTagPattern,
  syncAssetKeyPattern,
  syncAssetKinds,
  syncDeviceOsList,
  type AssetScope,
  type SyncAssetKind,
  type SyncAssetPayload,
  type SyncConflictResolution,
  type SyncDeviceOs,
} from './model.ts';

function parseBoolOption(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  throw new PierPluginCliError(
    'invalid_argument',
    `参数 ${flagName} 必须是布尔值（true/false），收到：${raw}`,
  );
}

function parseDeviceTagsCsv(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const tags = trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const tag of tags) {
    if (!deviceTagPattern.test(tag)) {
      throw new PierPluginCliError(
        'invalid_argument',
        `设备标签 "${tag}" 格式无效，仅允许小写字母、数字及 ._-（1~64 字符）。`,
      );
    }
  }
  return [...new Set(tags)].sort();
}

function parseOsCsv(raw: string): SyncDeviceOs[] {
  const allowed = new Set<string>(syncDeviceOsList);
  const values = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  for (const val of values) {
    if (!allowed.has(val)) {
      throw new PierPluginCliError(
        'invalid_argument',
        `--os 包含不支持的系统 "${val}"，可选值：${syncDeviceOsList.join(', ')}。`,
      );
    }
  }
  return [...new Set(values)] as SyncDeviceOs[];
}

function parseRuntimesCsv(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new SyncClient(ctx.client() as PierClient);

  const syncCmd = program
    .command('sync')
    .description('跨设备配置与记忆双向同步（Hub 标准源、Dry-run 计划、冲突处理、回滚与 Git 备份）');

  syncCmd
    .command('status')
    .description('查看全局同步状态、纳管资产统计、设备启停状态与备份摘要')
    .action(async () => {
      output(await client().status());
    });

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

  const assetCmd = syncCmd
    .command('asset')
    .description('查看或纳管 Hub 标准同步资产（memory / skill / rule / mcp，严禁明文密钥）');

  assetCmd
    .command('list')
    .description('列出 Hub 标准同步资产')
    .addOption(new Option('--kind <kind>', '按资产类型筛选').choices([...syncAssetKinds]))
    .option('--all', '包含已删除资产')
    .action(async (opts: { kind?: SyncAssetKind; all?: boolean }) => {
      output({
        assets: await client().listAssets({ kind: opts.kind, includeDeleted: !!opts.all }),
      });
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
    .action(
      async (opts: {
        kind: SyncAssetKind;
        key: string;
        title?: string;
        content?: string;
        file?: string;
        payloadJson?: string;
        os?: string;
        tags?: string;
        runtimes?: string;
        expectedRevision?: string;
      }) => {
        const key = opts.key.trim();
        if (!syncAssetKeyPattern.test(key)) {
          throw new PierPluginCliError(
            'invalid_argument',
            `--key "${key}" 格式无效，仅允许小写字母、数字及 ._-（1~64 字符）。`,
          );
        }

        const sourcesCount = [opts.content, opts.file, opts.payloadJson].filter(
          (v) => v !== undefined,
        ).length;
        if (sourcesCount === 0) {
          throw new PierPluginCliError(
            'invalid_argument',
            '必须通过 --content、--file 或 --payload-json 提供资产内容。',
          );
        }
        if (sourcesCount > 1) {
          throw new PierPluginCliError(
            'invalid_argument',
            '--content、--file 与 --payload-json 只能三选一。',
          );
        }

        let payload: SyncAssetPayload;
        if (opts.payloadJson !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(opts.payloadJson);
          } catch {
            throw new PierPluginCliError(
              'invalid_argument',
              '--payload-json 必须是合法的 JSON 字符串。',
            );
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new PierPluginCliError('invalid_argument', '--payload-json 必须是 JSON 对象。');
          }
          payload = parsed as SyncAssetPayload;
        } else {
          if (opts.kind === 'mcp') {
            throw new PierPluginCliError(
              'invalid_argument',
              'mcp 类型资产请通过 --payload-json 提供配置（敏感变量须使用 ${ENV_VAR} 引用）。',
            );
          }
          const rawContent =
            opts.file !== undefined ? await readFile(opts.file, 'utf8') : (opts.content ?? '');
          const trimmedTitle = opts.title?.trim();
          if (opts.kind === 'skill') {
            payload = {
              ...(trimmedTitle ? { description: trimmedTitle } : {}),
              files: [{ path: 'SKILL.md', content: rawContent }],
            };
          } else {
            payload = {
              ...(trimmedTitle ? { title: trimmedTitle } : {}),
              content: rawContent,
            };
          }
        }

        const scope: AssetScope = {
          ...(opts.os !== undefined && opts.os.trim() ? { os: parseOsCsv(opts.os) } : {}),
          ...(opts.tags !== undefined && opts.tags.trim()
            ? { deviceTags: parseDeviceTagsCsv(opts.tags) }
            : {}),
          ...(opts.runtimes !== undefined && opts.runtimes.trim()
            ? { runtimeIds: parseRuntimesCsv(opts.runtimes) }
            : {}),
        };

        let expectedRevision: number | undefined;
        if (opts.expectedRevision !== undefined) {
          const num = Number(opts.expectedRevision);
          if (!Number.isInteger(num) || num < 0) {
            throw new PierPluginCliError(
              'invalid_argument',
              '--expected-revision 必须是非负整数。',
            );
          }
          expectedRevision = num;
        }

        output(
          await client().upsertAsset({
            kind: opts.kind,
            key,
            title: opts.title?.trim() || key,
            payload,
            scope,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          }),
        );
      },
    );

  syncCmd
    .command('device <deviceId>')
    .description('查看或更新单个设备的同步启停与标签配置（PATCH /api/sync/devices/:id）')
    .option('--enable', '启用该设备的跨设备同步')
    .option('--disable', '停用该设备的跨设备同步（生成计划时自动跳过）')
    .option('--tags <csv>', '设置设备同步标签（逗号分隔，传空字符串清空标签）')
    .action(
      async (deviceId: string, opts: { enable?: boolean; disable?: boolean; tags?: string }) => {
        if (opts.enable && opts.disable) {
          throw new PierPluginCliError('invalid_argument', '--enable 与 --disable 不能同时指定。');
        }
        const patch: { enabled?: boolean; deviceTags?: string[] } = {};
        if (opts.enable) patch.enabled = true;
        if (opts.disable) patch.enabled = false;
        if (opts.tags !== undefined) {
          patch.deviceTags = parseDeviceTagsCsv(opts.tags);
        }
        if (Object.keys(patch).length === 0) {
          output(await client().getDevice(deviceId));
          return;
        }
        output(await client().updateDevice(deviceId, patch));
      },
    );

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
            throw new PierPluginCliError(
              'invalid_argument',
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
    .command('backup-config')
    .description('读取或更新私有 Git 自动备份策略（GET/PUT /api/sync/backup）')
    .option('--remote <url>', '设置私有 Git 远端地址（使用本机 SSH Agent / credential helper）')
    .option('--branch <name>', '设置备份分支名')
    .option('--enable', '启用私有 Git 单向备份')
    .option('--disable', '停用私有 Git 单向备份')
    .option('--auto', '启用应用同步后自动备份')
    .option('--no-auto', '关闭应用同步后自动备份')
    .option('--auto-backup <bool>', '显式设置是否自动备份（true|false）')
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
