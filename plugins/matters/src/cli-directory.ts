import { randomUUID } from 'node:crypto';
import { type Command, InvalidArgumentError, Option } from 'commander';
import { peerMessageReplyModes, type PeerMessageReplyMode } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { ExternalDirectoryClient } from './directory-client.ts';
import { directoryLimits, type UpdateExternalCoordinatorInput } from './directory-model.ts';

function collectRepeatable(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function parseIntRange(raw: string, label: string, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new InvalidArgumentError(`${label}必须是 ${min} 到 ${max} 的整数。`);
  }
  return n;
}

export function registerDirectoryCli(
  matterCommand: Command,
  getClient: () => PierClient,
  output: (value: unknown) => void,
): void {
  const dirClient = () => new ExternalDirectoryClient(getClient());

  const directory = matterCommand
    .command('directory')
    .description('管理中心 Hub 对外应答主控名录与防环跨主控呼叫');

  directory
    .command('list')
    .description('检索或列出已登记的对外应答主控')
    .option('-q, --query <keyword>', '按名称、模块、说明或负责人模糊检索')
    .option('--enabled-only', '仅列出已启用的对外主控')
    .action(async (opts: { query?: string; enabledOnly?: boolean }) => {
      output(
        await dirClient().list({
          ...(opts.query && { q: opts.query }),
          ...(opts.enabledOnly && { enabledOnly: true }),
        }),
      );
    });

  directory
    .command('register')
    .description('登记一个对外应答主控到中心名录')
    .requiredOption('--name <name>', '对外主控短名称')
    .requiredOption('--module <module>', '负责模块/仓库短标签')
    .requiredOption('--session <sessionId>', '目标会话 ID（支持本机或跨设备联邦会话 ID）')
    .option('--description <text>', '对外能力与边界说明')
    .option('--matter <matterId>', '可选关联事项 ID')
    .option('--owner <name>', '可选负责人显示名')
    .option('--disabled', '登记时默认处于停用状态')
    .option(
      '--max-relay-rounds <n>',
      `跨主控互回轮次上限（${directoryLimits.minRelayRounds}-${directoryLimits.maxRelayRounds}，默认 ${directoryLimits.defaultRelayRounds}）`,
      (v) =>
        parseIntRange(
          v,
          'maxRelayRounds',
          directoryLimits.minRelayRounds,
          directoryLimits.maxRelayRounds,
        ),
    )
    .option('--disallow-tool <name>', '默认禁用工具名（可重复）', collectRepeatable)
    .action(
      async (opts: {
        name: string;
        module: string;
        session: string;
        description?: string;
        matter?: string;
        owner?: string;
        disabled?: boolean;
        maxRelayRounds?: number;
        disallowTool?: string[];
      }) => {
        output(
          await dirClient().register({
            name: opts.name,
            module: opts.module,
            sessionId: opts.session,
            ...(opts.description !== undefined && { description: opts.description }),
            ...(opts.matter && { matterId: opts.matter }),
            ...(opts.owner && { ownerName: opts.owner }),
            ...(opts.disabled && { enabled: false }),
            ...(opts.maxRelayRounds !== undefined && { maxRelayRounds: opts.maxRelayRounds }),
            ...(opts.disallowTool?.length && { defaultDisallowedTools: opts.disallowTool }),
          }),
        );
      },
    );

  directory
    .command('update <id>')
    .description('更新对外应答主控名录项（支持一键启停与轮次调整）')
    .option('--name <name>', '更新短名称')
    .option('--module <module>', '更新负责模块/仓库短标签')
    .option('--description <text>', '更新对外能力与边界说明')
    .option('--session <sessionId>', '更新目标会话 ID')
    .option('--matter <matterId>', '更新关联事项 ID')
    .option('--clear-matter', '清除关联事项 ID')
    .option('--owner <name>', '更新负责人显示名')
    .option('--clear-owner', '清除负责人显示名')
    .option('--enable', '启用该对外主控')
    .option('--disable', '一键停用该对外主控')
    .option('--max-relay-rounds <n>', '更新最大互回轮次（1-10）', (v) =>
      parseIntRange(
        v,
        'maxRelayRounds',
        directoryLimits.minRelayRounds,
        directoryLimits.maxRelayRounds,
      ),
    )
    .option('--disallow-tool <name>', '替换默认禁用工具列表（可重复）', collectRepeatable)
    .option('--clear-disallowed-tools', '清空默认禁用工具列表')
    .action(
      async (
        id: string,
        opts: {
          name?: string;
          module?: string;
          description?: string;
          session?: string;
          matter?: string;
          clearMatter?: boolean;
          owner?: string;
          clearOwner?: boolean;
          enable?: boolean;
          disable?: boolean;
          maxRelayRounds?: number;
          disallowTool?: string[];
          clearDisallowedTools?: boolean;
        },
      ) => {
        if (opts.enable && opts.disable) {
          throw new InvalidArgumentError('--enable 与 --disable 不能同时指定。');
        }
        const patch: UpdateExternalCoordinatorInput = {};
        if (opts.name !== undefined) patch.name = opts.name;
        if (opts.module !== undefined) patch.module = opts.module;
        if (opts.description !== undefined) patch.description = opts.description;
        if (opts.session !== undefined) patch.sessionId = opts.session;
        if (opts.clearMatter) patch.matterId = null;
        else if (opts.matter !== undefined) patch.matterId = opts.matter;
        if (opts.clearOwner) patch.ownerName = null;
        else if (opts.owner !== undefined) patch.ownerName = opts.owner;
        if (opts.enable) patch.enabled = true;
        if (opts.disable) patch.enabled = false;
        if (opts.maxRelayRounds !== undefined) patch.maxRelayRounds = opts.maxRelayRounds;
        if (opts.clearDisallowedTools) patch.defaultDisallowedTools = null;
        else if (opts.disallowTool) patch.defaultDisallowedTools = opts.disallowTool;
        if (Object.keys(patch).length === 0) {
          throw new InvalidArgumentError('请至少提供一个可更新字段。');
        }
        output(await dirClient().update(id, patch));
      },
    );

  directory
    .command('remove <id>')
    .description('从名录中移除指定对外应答主控')
    .action(async (id: string) => {
      output(await dirClient().remove(id));
    });

  directory
    .command('call <id>')
    .description('向名录中的对外应答主控发起防环、可追溯的跨主控呼叫')
    .requiredOption('--text <text>', '发送给对外主控的问题或协作请求')
    .option('--from-session <sessionId>', '来源会话 ID（默认读取 PIER_SESSION_ID）')
    .addOption(
      new Option('--reply-mode <mode>', '回传模式（有来源会话默认 send-back）').choices([
        ...peerMessageReplyModes,
      ]),
    )
    .option('--relay-round <n>', '当前互回轮次（默认 1）', (v) =>
      parseIntRange(v, 'relayRound', 1, 100),
    )
    .option('--disallow-tool <name>', '本次呼叫额外禁用的工具名（可重复）', collectRepeatable)
    .option('--request-id <uuid>', '幂等请求 ID（省略自动生成）')
    .action(
      async (
        id: string,
        opts: {
          text: string;
          fromSession?: string;
          replyMode?: PeerMessageReplyMode;
          relayRound?: number;
          disallowTool?: string[];
          requestId?: string;
        },
      ) => {
        const fromSessionId = opts.fromSession?.trim() || process.env.PIER_SESSION_ID?.trim();
        const requestId = opts.requestId ?? randomUUID();
        console.error('operationId=' + requestId);
        output(
          await dirClient().call(id, {
            text: opts.text,
            ...(fromSessionId && { fromSessionId }),
            ...(opts.replyMode && { replyMode: opts.replyMode }),
            ...(opts.relayRound !== undefined && { relayRound: opts.relayRound }),
            ...(opts.disallowTool?.length && { disallowedTools: opts.disallowTool }),
            requestId,
          }),
        );
      },
    );

  directory
    .command('calls')
    .description('查看最近跨主控呼叫审计日志')
    .option('--directory <id>', '按对外主控名录 ID 筛选')
    .option(
      '--limit <n>',
      `返回条数（1-${directoryLimits.maxCallsLimit}，默认 ${directoryLimits.defaultCallsLimit}）`,
      (v) => parseIntRange(v, 'limit', 1, directoryLimits.maxCallsLimit),
    )
    .action(async (opts: { directory?: string; limit?: number }) => {
      output(
        await dirClient().listCalls({
          ...(opts.directory && { directoryId: opts.directory }),
          ...(opts.limit !== undefined && { limit: opts.limit }),
        }),
      );
    });
}
