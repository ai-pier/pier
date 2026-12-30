import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { BriefingClient } from './client.ts';
import {
  inboxRuleActions,
  inboxRuleSourceModes,
  inboxSourceRoles,
  type InboxFilterRulePatch,
  type InboxRuleAction,
  type InboxRuleSourceMode,
  type InboxSourceRole,
} from './model.ts';

export interface RulesCliHelpers {
  createClient(ctx: PierPluginCliContext): BriefingClient;
  emitResult(
    ctx: PierPluginCliContext,
    program: Command,
    opts: { json?: boolean },
    data: unknown,
    humanText: string,
  ): void;
  parseBool(raw: string, flag: string): boolean;
  parseIntOpt(raw: string, flag: string): number;
}

function parseCsvOpt(
  raw: string | undefined,
  flag: string,
  allowClear: false,
): string[] | undefined;
function parseCsvOpt(
  raw: string | undefined,
  flag: string,
  allowClear: true,
): string[] | null | undefined;
function parseCsvOpt(
  raw: string | undefined,
  flag: string,
  allowClear: boolean,
): string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === '') {
    if (allowClear) return null;
    throw new PierPluginCliError('invalid_argument', `${flag} cannot be empty`, {
      exitCode: 2,
      recoverable: true,
    });
  }
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) {
    throw new PierPluginCliError(
      'invalid_argument',
      allowClear
        ? `${flag} must contain at least one non-empty value (pass "" to clear)`
        : `${flag} must contain at least one non-empty value`,
      {
        exitCode: 2,
        recoverable: true,
      },
    );
  }
  return list;
}

function parseOptionalTargetSession(raw: string | undefined, allowClear: false): string | undefined;
function parseOptionalTargetSession(
  raw: string | undefined,
  allowClear: true,
): string | null | undefined;
function parseOptionalTargetSession(
  raw: string | undefined,
  allowClear: boolean,
): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === '') {
    if (allowClear) return null;
    throw new PierPluginCliError('invalid_argument', '--target-session cannot be empty', {
      exitCode: 2,
      recoverable: true,
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PierPluginCliError(
      'invalid_argument',
      allowClear
        ? '--target-session must be non-empty (pass "" to clear)'
        : '--target-session must be non-empty',
      {
        exitCode: 2,
        recoverable: true,
      },
    );
  }
  return trimmed;
}

function validateRoles(roles: readonly string[] | undefined): InboxSourceRole[] | undefined {
  if (!roles) return undefined;
  for (const r of roles) {
    if (!inboxSourceRoles.includes(r as InboxSourceRole)) {
      throw new PierPluginCliError('invalid_argument', `Invalid role: ${r}`, {
        exitCode: 2,
      });
    }
  }
  return roles as InboxSourceRole[];
}

function validateSourceMode(source: string | undefined): InboxRuleSourceMode | undefined {
  if (source === undefined) return undefined;
  if (!inboxRuleSourceModes.includes(source as InboxRuleSourceMode)) {
    throw new PierPluginCliError('invalid_argument', `Invalid source mode: ${source}`, {
      exitCode: 2,
    });
  }
  return source as InboxRuleSourceMode;
}

function validateAction(action: string | undefined): InboxRuleAction | undefined {
  if (action === undefined) return undefined;
  if (!inboxRuleActions.includes(action as InboxRuleAction)) {
    throw new PierPluginCliError('invalid_argument', `Invalid action: ${action}`, {
      exitCode: 2,
    });
  }
  return action as InboxRuleAction;
}

interface RuleFlagOpts {
  name?: string;
  enabled?: string;
  priority?: string;
  roles?: string;
  source?: string;
  agents?: string;
  devices?: string;
  cwdPrefixes?: string;
  includeSessions?: string;
  groups?: string;
  excludeGroups?: string;
  excludeSessions?: string;
  matchKeywords?: string;
  ignoreKeywords?: string;
  action?: string;
  coordinator?: string;
  targetSession?: string;
  json?: boolean;
}

function attachSharedRuleFlags(cmd: Command, isUpdate: boolean): Command {
  const clearHint = isUpdate ? '（传空字符串清除）' : '';
  return cmd
    .option('--enabled <bool>', '是否启用（true|false）')
    .option('--priority <n>', '优先级（数字越小越优先）', isUpdate ? undefined : '50')
    .option('--roles <csv>', `会话角色（${inboxSourceRoles.join('|')}）${clearHint}`)
    .option(
      '--source <mode>',
      `兼容信源模式（${inboxRuleSourceModes.join('|')}）`,
      isUpdate ? undefined : 'leads',
    )
    .option('--agents <csv>', `限定 Agent（如 codex,claude）${clearHint}`)
    .option('--devices <csv>', `限定设备 ID（local 或远程设备 ID）${clearHint}`)
    .option('--cwd-prefixes <csv>', `按工作目录前缀匹配（逗号分隔）${clearHint}`)
    .option('--include-sessions <csv>', `指定包含会话 ID（逗号分隔）${clearHint}`)
    .option('--groups <csv>', `可选拓扑分组 ID（逗号分隔）${clearHint}`)
    .option('--exclude-groups <csv>', `排除拓扑分组 ID（逗号分隔）${clearHint}`)
    .option('--exclude-sessions <csv>', `排除会话 ID（逗号分隔）${clearHint}`)
    .option('--match-keywords <csv>', `命中关键词（逗号分隔）${clearHint}`)
    .option('--ignore-keywords <csv>', `零 Token 忽略关键词（逗号分隔）${clearHint}`)
    .option(
      '--action <action>',
      `命中动作（${inboxRuleActions.join('|')}）`,
      isUpdate ? undefined : 'triage',
    )
    .option('--coordinator <id>', '目标分拣实例 ID', isUpdate ? undefined : 'global')
    .option('--target-session <sessionId>', `可选直接覆写目标处理会话 ID${clearHint}`)
    .option('--json', '以 JSON 格式输出');
}

export function registerRulesAndFlushCli(
  ctx: PierPluginCliContext,
  program: Command,
  briefing: Command,
  helpers: RulesCliHelpers,
): void {
  briefing
    .command('flush')
    .description('跳过防抖窗口，立即将排队中的来源会话消息发往目标分拣会话')
    .option('--coordinator <id>', '目标分拣实例 ID 或 session:<sessionId>')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { coordinator?: string; json?: boolean }) => {
      const data = await helpers.createClient(ctx).flushTriage(opts.coordinator);
      const text = data.ok
        ? data.started
          ? '已立即触发批次分拣。'
          : '当前无待分拣排队消息（或已在分拣中）。'
        : `触发分拣失败：${data.error ?? '未知错误'}`;
      helpers.emitResult(ctx, program, opts, data, text);
    });

  const rulesCmd = briefing.command('rules').description('管理通用会话消息路由与过滤规则');

  rulesCmd
    .command('list')
    .description('列出全部路由过滤规则（按优先级排序）')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { json?: boolean }) => {
      const data = await helpers.createClient(ctx).listRules();
      const text =
        data.rules.length === 0
          ? '暂无过滤规则。'
          : data.rules
              .map(
                (r) =>
                  `[P${r.priority}][${r.enabled ? 'ON' : 'OFF'}][${r.action}] ${r.id} · ${r.name}${r.targetSessionId ? ` -> ${r.targetSessionId}` : ''}`,
              )
              .join('\n');
      helpers.emitResult(ctx, program, opts, data, text);
    });

  attachSharedRuleFlags(
    rulesCmd
      .command('create')
      .alias('add')
      .description('创建一条通用会话消息路由过滤规则')
      .requiredOption('--name <name>', '规则名称'),
    false,
  ).action(async (opts: RuleFlagOpts & { name: string }) => {
    const roles = validateRoles(parseCsvOpt(opts.roles, '--roles', false));
    const sourceMode = validateSourceMode(opts.source ?? 'leads')!;
    const action = validateAction(opts.action ?? 'triage')!;
    const targetSessionId = parseOptionalTargetSession(opts.targetSession, false);
    const data = await helpers.createClient(ctx).createRule({
      name: opts.name,
      ...(opts.enabled !== undefined && {
        enabled: helpers.parseBool(opts.enabled, '--enabled'),
      }),
      priority: opts.priority !== undefined ? helpers.parseIntOpt(opts.priority, '--priority') : 50,
      ...(roles && { sourceRoles: roles }),
      sourceMode,
      agents: parseCsvOpt(opts.agents, '--agents', false),
      deviceIds: parseCsvOpt(opts.devices, '--devices', false),
      cwdPrefixes: parseCsvOpt(opts.cwdPrefixes, '--cwd-prefixes', false),
      includeSessionIds: parseCsvOpt(opts.includeSessions, '--include-sessions', false),
      groupIds: parseCsvOpt(opts.groups, '--groups', false),
      excludeGroupIds: parseCsvOpt(opts.excludeGroups, '--exclude-groups', false),
      excludeSessionIds: parseCsvOpt(opts.excludeSessions, '--exclude-sessions', false),
      matchKeywords: parseCsvOpt(opts.matchKeywords, '--match-keywords', false),
      ignoreKeywords: parseCsvOpt(opts.ignoreKeywords, '--ignore-keywords', false),
      action,
      coordinatorId: opts.coordinator ?? 'global',
      ...(targetSessionId !== undefined && { targetSessionId }),
    });
    helpers.emitResult(ctx, program, opts, data, `已创建规则 ${data.rule.id}: ${data.rule.name}`);
  });

  attachSharedRuleFlags(
    rulesCmd
      .command('update <id>')
      .description('更新一条现有路由过滤规则（可选字段传空字符串可清除）')
      .option('--name <name>', '规则名称'),
    true,
  ).action(async (id: string, opts: RuleFlagOpts) => {
    const patch: InboxFilterRulePatch = {};
    if (opts.name !== undefined) patch.name = opts.name;
    if (opts.enabled !== undefined) patch.enabled = helpers.parseBool(opts.enabled, '--enabled');
    if (opts.priority !== undefined) {
      patch.priority = helpers.parseIntOpt(opts.priority, '--priority');
    }
    const parsedRoles = parseCsvOpt(opts.roles, '--roles', true);
    if (parsedRoles !== undefined) {
      patch.sourceRoles = parsedRoles ? validateRoles(parsedRoles)! : null;
    }
    const sourceMode = validateSourceMode(opts.source);
    if (sourceMode !== undefined) patch.sourceMode = sourceMode;
    const agents = parseCsvOpt(opts.agents, '--agents', true);
    if (agents !== undefined) patch.agents = agents;
    const deviceIds = parseCsvOpt(opts.devices, '--devices', true);
    if (deviceIds !== undefined) patch.deviceIds = deviceIds;
    const cwdPrefixes = parseCsvOpt(opts.cwdPrefixes, '--cwd-prefixes', true);
    if (cwdPrefixes !== undefined) patch.cwdPrefixes = cwdPrefixes;
    const includeSessions = parseCsvOpt(opts.includeSessions, '--include-sessions', true);
    if (includeSessions !== undefined) patch.includeSessionIds = includeSessions;
    const groupIds = parseCsvOpt(opts.groups, '--groups', true);
    if (groupIds !== undefined) patch.groupIds = groupIds;
    const excludeGroupIds = parseCsvOpt(opts.excludeGroups, '--exclude-groups', true);
    if (excludeGroupIds !== undefined) patch.excludeGroupIds = excludeGroupIds;
    const excludeSessionIds = parseCsvOpt(opts.excludeSessions, '--exclude-sessions', true);
    if (excludeSessionIds !== undefined) patch.excludeSessionIds = excludeSessionIds;
    const matchKeywords = parseCsvOpt(opts.matchKeywords, '--match-keywords', true);
    if (matchKeywords !== undefined) patch.matchKeywords = matchKeywords;
    const ignoreKeywords = parseCsvOpt(opts.ignoreKeywords, '--ignore-keywords', true);
    if (ignoreKeywords !== undefined) patch.ignoreKeywords = ignoreKeywords;
    const action = validateAction(opts.action);
    if (action !== undefined) patch.action = action;
    if (opts.coordinator !== undefined) patch.coordinatorId = opts.coordinator;
    const targetSessionId = parseOptionalTargetSession(opts.targetSession, true);
    if (targetSessionId !== undefined) patch.targetSessionId = targetSessionId;

    const data = await helpers.createClient(ctx).updateRule(id, patch);
    helpers.emitResult(ctx, program, opts, data, `已更新规则 ${data.rule.id}: ${data.rule.name}`);
  });

  rulesCmd
    .command('delete <id>')
    .description('删除一条过滤规则')
    .option('--json', '以 JSON 格式输出')
    .action(async (id: string, opts: { json?: boolean }) => {
      const data = await helpers.createClient(ctx).deleteRule(id);
      helpers.emitResult(
        ctx,
        program,
        opts,
        data,
        data.deleted ? `已删除规则 ${id}` : `规则 ${id} 不存在`,
      );
    });

  rulesCmd
    .command('explain')
    .description('诊断某条会话消息将命中哪条规则、动作及目标会话')
    .requiredOption('--session <sessionId>', '会话 ID')
    .option('--text <text>', '消息正文', '')
    .option('--agent <agent>', 'Agent 类型')
    .option('--device <deviceId>', '设备 ID')
    .option('--cwd <path>', '工作目录')
    .option('--role <role>', '拓扑角色（lead|managed_child|member）')
    .option('--group <groupId>', '可选拓扑分组 ID')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (opts: {
        session: string;
        text?: string;
        agent?: string;
        device?: string;
        cwd?: string;
        role?: 'lead' | 'managed_child' | 'member';
        group?: string;
        json?: boolean;
      }) => {
        const data = await helpers.createClient(ctx).explainRule({
          sessionId: opts.session,
          eventType: 'turn.completed',
          text: opts.text ?? '',
          ...(opts.agent && { agent: opts.agent }),
          ...(opts.device && { deviceId: opts.device }),
          ...(opts.cwd && { cwd: opts.cwd }),
          ...(opts.role && { role: opts.role }),
          ...(opts.group && { groupId: opts.group }),
        });
        const ev = data.evaluation;
        helpers.emitResult(
          ctx,
          program,
          opts,
          data,
          `action=${ev.action} | matched=${ev.matched} | rule=${ev.ruleId ?? 'none'}${ev.targetSessionId ? ` | target=${ev.targetSessionId}` : ''} | reason=${ev.reason}`,
        );
      },
    );
}
