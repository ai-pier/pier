import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { BriefingClient } from './client.ts';
import {
  inboxRuleActions,
  inboxRuleSourceModes,
  inboxSourceRoles,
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
  parseIntOpt(raw: string, flag: string): number;
}

function splitCsv(raw?: string): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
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

  rulesCmd
    .command('create')
    .description('创建一条通用会话消息路由过滤规则')
    .requiredOption('--name <name>', '规则名称')
    .option('--priority <n>', '优先级（数字越小越优先）', '50')
    .option('--roles <csv>', `会话角色（${inboxSourceRoles.join('|')}）`)
    .option('--source <mode>', `兼容信源模式（${inboxRuleSourceModes.join('|')}）`, 'leads')
    .option('--agents <csv>', '限定 Agent（如 codex,claude）')
    .option('--devices <csv>', '限定设备 ID（local 或远程设备 ID）')
    .option('--cwd-prefixes <csv>', '按工作目录前缀匹配（逗号分隔）')
    .option('--include-sessions <csv>', '指定包含会话 ID（逗号分隔）')
    .option('--groups <csv>', '可选拓扑分组 ID（逗号分隔）')
    .option('--exclude-groups <csv>', '排除拓扑分组 ID（逗号分隔）')
    .option('--exclude-sessions <csv>', '排除会话 ID（逗号分隔）')
    .option('--match-keywords <csv>', '命中关键词（逗号分隔）')
    .option('--ignore-keywords <csv>', '零 Token 忽略关键词（逗号分隔）')
    .option('--action <action>', `命中动作（${inboxRuleActions.join('|')}）`, 'triage')
    .option('--coordinator <id>', '目标分拣实例 ID', 'global')
    .option('--target-session <sessionId>', '可选直接覆写目标处理会话 ID')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (opts: {
        name: string;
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
      }) => {
        const rawRoles = splitCsv(opts.roles);
        if (rawRoles) {
          for (const r of rawRoles) {
            if (!inboxSourceRoles.includes(r as InboxSourceRole)) {
              throw new PierPluginCliError('invalid_argument', `Invalid role: ${r}`, {
                exitCode: 2,
              });
            }
          }
        }
        if (opts.source && !inboxRuleSourceModes.includes(opts.source as InboxRuleSourceMode)) {
          throw new PierPluginCliError('invalid_argument', `Invalid source mode: ${opts.source}`, {
            exitCode: 2,
          });
        }
        if (opts.action && !inboxRuleActions.includes(opts.action as InboxRuleAction)) {
          throw new PierPluginCliError('invalid_argument', `Invalid action: ${opts.action}`, {
            exitCode: 2,
          });
        }
        const data = await helpers.createClient(ctx).createRule({
          name: opts.name,
          priority: opts.priority ? helpers.parseIntOpt(opts.priority, '--priority') : 50,
          ...(rawRoles && { sourceRoles: rawRoles as InboxSourceRole[] }),
          sourceMode: (opts.source ?? 'leads') as InboxRuleSourceMode,
          agents: splitCsv(opts.agents),
          deviceIds: splitCsv(opts.devices),
          cwdPrefixes: splitCsv(opts.cwdPrefixes),
          includeSessionIds: splitCsv(opts.includeSessions),
          groupIds: splitCsv(opts.groups),
          excludeGroupIds: splitCsv(opts.excludeGroups),
          excludeSessionIds: splitCsv(opts.excludeSessions),
          matchKeywords: splitCsv(opts.matchKeywords),
          ignoreKeywords: splitCsv(opts.ignoreKeywords),
          action: (opts.action ?? 'triage') as InboxRuleAction,
          coordinatorId: opts.coordinator ?? 'global',
          ...(opts.targetSession?.trim() && { targetSessionId: opts.targetSession.trim() }),
        });
        helpers.emitResult(
          ctx,
          program,
          opts,
          data,
          `已创建规则 ${data.rule.id}: ${data.rule.name}`,
        );
      },
    );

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
