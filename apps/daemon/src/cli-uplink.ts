import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { InvalidArgumentError } from 'commander';
import {
  uplinkAccessLevels,
  type PairHubUplinkInput,
  type UpdateHubUplinkInput,
  type UplinkAccessLevel,
  type UplinkPolicy,
} from '@ai-pier/core';
import type { CliContext } from './cli.ts';

function collectRepeatable(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function parseUplinkAccessOption(raw: string): UplinkAccessLevel {
  const normalized = raw.trim();
  if ((uplinkAccessLevels as readonly string[]).includes(normalized)) {
    return normalized as UplinkAccessLevel;
  }
  throw new InvalidArgumentError(`权限档位无效，可选：${uplinkAccessLevels.join(' | ')}。`);
}

function parseBoolOption(raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  throw new InvalidArgumentError(`布尔值无效：${raw}（请传入 true 或 false）。`);
}

function resolveWorkspaceArgs(dirs: readonly string[] | undefined): string[] | undefined {
  if (!dirs || dirs.length === 0) return undefined;
  return dirs.map((dir) => resolve(dir.trim()));
}

export function resolveUplinkAuthToken(opts: { token?: string; authCommand?: string }): string {
  const direct = opts.token?.trim() || '';
  if (direct) return direct;
  if (opts.authCommand) {
    return execSync(opts.authCommand, {
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['inherit', 'pipe', 'inherit'],
    }).trim();
  }
  return '';
}

export interface UplinkPairCliOptions {
  hub?: string;
  pair?: string;
  token?: string;
  authCommand?: string;
  invitation?: string;
  pin?: string;
  name?: string;
  consoleUrl?: string;
  access?: UplinkAccessLevel;
  allowWorkspace?: string[];
  excludeWorkspace?: string[];
  allowSession?: string[];
  disallowTool?: string[];
  allowAutoUpdate?: boolean;
  allowPlugins?: boolean;
}

function normalizeTrimmedArgs(items: readonly string[] | undefined): string[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.map((item) => item.trim()).filter(Boolean);
}

export function buildPairUplinkInput(opts: UplinkPairCliOptions): PairHubUplinkInput {
  const policy: Partial<UplinkPolicy> = {};
  if (opts.access) policy.access = opts.access;
  const allowed = resolveWorkspaceArgs(opts.allowWorkspace);
  if (allowed) policy.allowedWorkspaces = allowed;
  const excluded = resolveWorkspaceArgs(opts.excludeWorkspace);
  if (excluded) policy.excludedWorkspaces = excluded;
  const allowedSessions = normalizeTrimmedArgs(opts.allowSession);
  if (allowedSessions) policy.allowedSessionIds = allowedSessions;
  const disallowedTools = normalizeTrimmedArgs(opts.disallowTool);
  if (disallowedTools) policy.disallowedTools = disallowedTools;
  if (opts.allowAutoUpdate !== undefined) policy.allowAutoUpdate = opts.allowAutoUpdate;
  if (opts.allowPlugins !== undefined) policy.allowPlugins = opts.allowPlugins;

  const base: PairHubUplinkInput = {
    ...(opts.pin && { pin: opts.pin.trim() }),
    ...(opts.name && { name: opts.name.trim() }),
    ...(opts.consoleUrl && { consoleUrl: opts.consoleUrl.trim() }),
    ...(Object.keys(policy).length > 0 && { policy }),
  };

  if (opts.invitation?.trim()) {
    return { ...base, invitation: opts.invitation.trim() };
  }
  if (!opts.hub?.trim()) {
    throw new InvalidArgumentError('请提供 --hub <origin> 或 --invitation <link>。');
  }
  if (opts.pair?.trim()) {
    return { ...base, origin: opts.hub.trim(), code: opts.pair.trim() };
  }
  const authToken = resolveUplinkAuthToken(opts);
  if (!authToken) {
    throw new InvalidArgumentError(
      '连接 --hub 时请提供 --pair <code>、--token <token>、--auth-command <cmd> 或 --invitation <link>。',
    );
  }
  return { ...base, origin: opts.hub.trim(), token: authToken };
}

export function registerUplinkCommands(cli: CliContext): void {
  const { program, client, output } = cli;

  const uplink = program
    .command('uplink')
    .description('管理多目标中心化上行上报（保留本地个人 Hub，不降级为采集节点）');

  uplink
    .command('list')
    .description('查看所有已配置的上行上报通道及状态')
    .action(async () => {
      output(await client().listUplinks());
    });

  uplink
    .command('add')
    .description('配对并添加一条中心化 Hub 上行上报通道（按通道设置限制策略）')
    .option('--hub <origin>', '目标中心化 Hub 地址（https://... 或本机地址）')
    .option('--pair <code>', '目标 Hub 签发的一次性短配对码')
    .option('--token <token>', '目标 Hub 的入网授权 Bearer Token')
    .option('--auth-command <cmd>', '执行命令读取标准输出作为入网 Bearer Token')
    .option('--invitation <link>', '目标 Hub 签发的完整 pier://pair 配对链接')
    .option('--pin <pin>', '可选 HTTPS 证书 SHA-256 指纹')
    .option('--name <name>', '可选上行通道显示名称')
    .option('--console-url <url>', '可选目标中心控制台页面 URL')
    .option(
      '--access <level>',
      '操作权限上限：catalog_only | read_only_fork（默认） | coordinator_inbox | full',
      parseUplinkAccessOption,
    )
    .option('--allow-workspace <dir>', '仅允许上报/访问的工作区目录（可重复）', collectRepeatable)
    .option('--exclude-workspace <dir>', '禁止上报/访问的工作区目录（可重复）', collectRepeatable)
    .option('--allow-session <id>', '仅允许暴露的本机会话 ID 白名单（可重复）', collectRepeatable)
    .option(
      '--disallow-tool <name>',
      '经此通道发往对外主控时默认禁用的工具名（可重复）',
      collectRepeatable,
    )
    .option('--allow-auto-update', '允许该中心远程触发本机自动更新（默认关闭）')
    .option('--allow-plugins', '允许该中心远程调用本机插件（默认关闭）')
    .action(async (opts: UplinkPairCliOptions) => {
      const payload = buildPairUplinkInput(opts);
      output(await client().pairUplink(payload));
    });

  uplink
    .command('update <id>')
    .alias('policy')
    .description('更新指定上行上报通道的启停状态、名称或限制策略（热生效）')
    .option('--enable', '启用该上行通道')
    .option('--disable', '暂停该上行通道并立即断开连接')
    .option('--name <name>', '更新通道名称')
    .option('--console-url <url>', '更新目标控制台 URL')
    .option(
      '--access <level>',
      '更新权限上限：catalog_only | read_only_fork | coordinator_inbox | full',
      parseUplinkAccessOption,
    )
    .option('--allow-workspace <dir>', '替换允许的工作区目录列表（可重复）', collectRepeatable)
    .option('--exclude-workspace <dir>', '替换排除的工作区目录列表（可重复）', collectRepeatable)
    .option('--clear-workspaces', '清除工作区白名单与排除目录限制')
    .option('--allow-session <id>', '替换白名单本机会话 ID 列表（可重复）', collectRepeatable)
    .option('--clear-allowed-sessions', '清空允许暴露的会话 ID 白名单（即时取消暴露）')
    .option(
      '--disallow-tool <name>',
      '替换入站发送时默认禁用的工具列表（可重复）',
      collectRepeatable,
    )
    .option('--clear-disallowed-tools', '清空默认禁用工具列表')
    .option('--allow-auto-update <bool>', '是否允许远程自动更新（true/false）', parseBoolOption)
    .option('--allow-plugins <bool>', '是否允许远程插件调用（true/false）', parseBoolOption)
    .action(
      async (
        id: string,
        opts: {
          enable?: boolean;
          disable?: boolean;
          name?: string;
          consoleUrl?: string;
          access?: UplinkAccessLevel;
          allowWorkspace?: string[];
          excludeWorkspace?: string[];
          clearWorkspaces?: boolean;
          allowSession?: string[];
          clearAllowedSessions?: boolean;
          disallowTool?: string[];
          clearDisallowedTools?: boolean;
          allowAutoUpdate?: boolean;
          allowPlugins?: boolean;
        },
      ) => {
        if (opts.enable && opts.disable) {
          throw new InvalidArgumentError('--enable 与 --disable 不能同时指定。');
        }
        const patch: UpdateHubUplinkInput = {};
        if (opts.enable) patch.enabled = true;
        if (opts.disable) patch.enabled = false;
        if (opts.name !== undefined) patch.name = opts.name.trim() || null;
        if (opts.consoleUrl !== undefined) patch.consoleUrl = opts.consoleUrl.trim() || null;

        const policy: Partial<UplinkPolicy> = {};
        if (opts.access) policy.access = opts.access;
        if (opts.clearWorkspaces) {
          policy.allowedWorkspaces = [];
          policy.excludedWorkspaces = [];
        } else {
          if (opts.allowWorkspace)
            policy.allowedWorkspaces = resolveWorkspaceArgs(opts.allowWorkspace);
          if (opts.excludeWorkspace)
            policy.excludedWorkspaces = resolveWorkspaceArgs(opts.excludeWorkspace);
        }
        if (opts.clearAllowedSessions) {
          policy.allowedSessionIds = [];
        } else if (opts.allowSession) {
          policy.allowedSessionIds = normalizeTrimmedArgs(opts.allowSession) ?? [];
        }
        if (opts.clearDisallowedTools) {
          policy.disallowedTools = [];
        } else if (opts.disallowTool) {
          policy.disallowedTools = normalizeTrimmedArgs(opts.disallowTool) ?? [];
        }
        if (opts.allowAutoUpdate !== undefined) policy.allowAutoUpdate = opts.allowAutoUpdate;
        if (opts.allowPlugins !== undefined) policy.allowPlugins = opts.allowPlugins;
        if (Object.keys(policy).length > 0) patch.policy = policy;

        output(await client().updateUplink(id, patch));
      },
    );

  uplink
    .command('remove <id>')
    .description('断开并删除指定的上行上报通道')
    .action(async (id: string) => {
      output(await client().deleteUplink(id));
    });
}
