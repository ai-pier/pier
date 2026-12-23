import { type Command, InvalidArgumentError, Option } from 'commander';
import {
  agentIdPattern,
  providerIdPattern,
  routingNeeds,
  routingOperations,
  routingPreferenceActions,
  routingRiskLevels,
  type RoutingNeed,
  type RoutingOperation,
  type RoutingPreferenceAction,
  type RoutingRiskLevel,
} from '@ai-pier/core';
import type { RoutingDecision, RoutingPreferenceRule } from '@ai-pier/core/routing';
import type { CliContext } from './cli.ts';

function formatDecisionText(decision: RoutingDecision): string {
  const lines: string[] = [`Status: ${decision.status}`];
  if (decision.agent) {
    const parts = [decision.agent];
    if (decision.settings?.provider) parts.push(`provider=${decision.settings.provider}`);
    if (decision.settings?.model) parts.push(`model=${decision.settings.model}`);
    if (decision.settings?.effort) parts.push(`effort=${decision.settings.effort}`);
    lines.push(`Selection: ${parts.join(' · ')}`);
  }
  lines.push(`Reasons: ${decision.reasons.join(', ')}`);
  const quotaBits = [`state=${decision.quota.state}`, `binding=${decision.quota.binding}`];
  if (decision.quota.ageSeconds !== undefined) quotaBits.push(`age=${decision.quota.ageSeconds}s`);
  if (decision.quota.weeklyRemainingPercent !== undefined) {
    quotaBits.push(`7d=${decision.quota.weeklyRemainingPercent.toFixed(1)}%`);
  }
  if (decision.quota.shortWindowRemainingPercent !== undefined) {
    quotaBits.push(`5h=${decision.quota.shortWindowRemainingPercent.toFixed(1)}%`);
  }
  lines.push(`Quota: ${quotaBits.join(' · ')}`);
  if (decision.blockedReason) lines.push(`Blocked: ${decision.blockedReason}`);
  if (decision.observationHint) lines.push(`Hint: ${decision.observationHint}`);
  lines.push(
    `Revision: catalog=${decision.revision.catalog} policy=${decision.revision.policy} preference=${decision.revision.preference} (ttl=${decision.validForSeconds}s)`,
  );
  return lines.join('\n') + '\n';
}

function formatPreferencesText(data: {
  scope: string;
  scopeId: string;
  rules: RoutingPreferenceRule[];
  revision: string;
}): string {
  const lines: string[] = [
    `Routing Preferences (${data.scope}:${data.scopeId} · ${data.revision})`,
  ];
  if (data.rules.length === 0) {
    lines.push('No preference rules configured in this scope.');
    return lines.join('\n') + '\n';
  }
  for (const rule of data.rules) {
    const matchers = [
      rule.role ? `role=${rule.role}` : undefined,
      rule.agent ? `agent=${rule.agent}` : undefined,
      rule.provider ? `provider=${rule.provider}` : undefined,
      rule.model ? `model=${rule.model}` : undefined,
      rule.effort ? `effort=${rule.effort}` : undefined,
    ].filter(Boolean);
    lines.push(
      `  [${rule.action}] ${rule.id} (v${rule.version}) ${matchers.join(' ')}${rule.note ? ` — ${rule.note}` : ''}`,
    );
  }
  return lines.join('\n') + '\n';
}

export function registerRouteCommands(cli: CliContext): void {
  const { program, client, output } = cli;
  const routeCmd = program
    .command('route')
    .description('只读模型×思考深度路由推荐与持久化偏好管理');

  routeCmd
    .command('recommend')
    .description('基于授权目录、只读配额与偏好计算推荐的模型和思考深度')
    .addOption(
      new Option('--operation <op>', '操作类型').choices([...routingOperations]).default('create'),
    )
    .option('--role <role>', '任务角色（如 work / review / plan / fast / visual）')
    .addOption(new Option('--risk <risk>', '任务风险等级').choices([...routingRiskLevels]))
    .option(
      '--needs <need>',
      '所需能力（可重复指定，如 images）',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('--agent <agent>', '显式指定运行时')
    .option('--provider <provider>', '显式指定模型通道')
    .option('--model <model>', '显式指定模型 ID 或别名')
    .option('--effort <effort>', '显式指定思考深度')
    .option('--device <deviceId>', '目标设备 ID')
    .option('--cwd <dir>', '目标工作目录')
    .option('--session <sessionId>', '续聊或 fork 的源会话 ID')
    .option('--scope <scope>', '共享偏好作用域类型')
    .option('--scope-id <id>', '共享偏好作用域 ID')
    .option('--weekly-reserve <percent>', '周余量硬门槛百分比（如 20）')
    .option('--require-fresh-quota', '要求新鲜已验证配额')
    .option('--allow-long-run', '允许自动委派或持续运行档位')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        opts: {
          operation: RoutingOperation;
          role?: string;
          risk?: RoutingRiskLevel;
          needs: string[];
          agent?: string;
          provider?: string;
          model?: string;
          effort?: string;
          device?: string;
          cwd?: string;
          session?: string;
          scope?: string;
          scopeId?: string;
          weeklyReserve?: string;
          requireFreshQuota?: boolean;
          allowLongRun?: boolean;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        if (opts.agent && !agentIdPattern.test(opts.agent)) {
          throw new InvalidArgumentError('无效的运行时 ID');
        }
        if (opts.provider && !providerIdPattern.test(opts.provider)) {
          throw new InvalidArgumentError('无效的模型通道 ID');
        }
        if ((opts.operation === 'reply' || opts.operation === 'fork') && !opts.session) {
          throw new InvalidArgumentError(
            `--operation ${opts.operation} 必须同时提供 --session <sessionId>`,
          );
        }
        const needs: RoutingNeed[] = [];
        for (const rawNeed of opts.needs) {
          if (!(routingNeeds as readonly string[]).includes(rawNeed)) {
            throw new InvalidArgumentError(
              `未知的 --needs 值 "${rawNeed}"（仅支持：${routingNeeds.join(', ')}）`,
            );
          }
          if (!needs.includes(rawNeed as RoutingNeed)) needs.push(rawNeed as RoutingNeed);
        }
        const explicit: Record<string, string> = {};
        if (opts.agent) explicit.agent = opts.agent;
        if (opts.provider) explicit.provider = opts.provider;
        if (opts.model) explicit.model = opts.model;
        if (opts.effort) explicit.effort = opts.effort;

        const target: Record<string, string> = {};
        if (opts.device) target.deviceId = opts.device;
        if (opts.cwd) target.cwd = opts.cwd;
        if (opts.session) target.sessionId = opts.session;

        const budget: Record<string, unknown> = {};
        if (opts.weeklyReserve !== undefined) {
          const value = Number(opts.weeklyReserve);
          if (!Number.isFinite(value) || value < 0 || value > 100) {
            throw new InvalidArgumentError('--weekly-reserve 必须为 0 到 100 之间的数字');
          }
          budget.weeklyReservePercent = value;
        }
        if (opts.requireFreshQuota) budget.requireFreshQuota = true;
        if (opts.allowLongRun) budget.allowLongRun = true;

        const payload: Record<string, unknown> = {
          operation: opts.operation,
          ...(opts.role && { role: opts.role }),
          ...(opts.risk && { risk: opts.risk }),
          ...(needs.length > 0 && { needs }),
          ...(Object.keys(budget).length > 0 && { budget }),
          ...(Object.keys(explicit).length > 0 && { explicit }),
          ...(Object.keys(target).length > 0 && { target }),
          ...(opts.scope && { scope: opts.scope }),
          ...(opts.scopeId && { scopeId: opts.scopeId }),
        };
        const decision = await client().requestJson<RoutingDecision>('/api/routing/recommend', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(decision);
        else process.stdout.write(formatDecisionText(decision));
      },
    );

  const prefCmd = routeCmd
    .command('preference')
    .alias('pref')
    .description('管理持久化模型路由偏好与禁用规则（默认作用域：个人工作区）');

  prefCmd
    .command('list')
    .description('列出当前工作区或指定作用域下的路由偏好规则')
    .option('--scope <scope>', '作用域类型（默认 workspace）')
    .option('--scope-id <id>', '作用域 ID')
    .addOption(new Option('--action <action>', '按动作过滤').choices([...routingPreferenceActions]))
    .option('--role <role>', '按角色过滤')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        opts: {
          scope?: string;
          scopeId?: string;
          action?: RoutingPreferenceAction;
          role?: string;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        const params = new URLSearchParams();
        if (opts.scope) params.set('scope', opts.scope);
        if (opts.scopeId) params.set('scopeId', opts.scopeId);
        if (opts.action) params.set('action', opts.action);
        if (opts.role) params.set('role', opts.role);
        const res = await client().requestJson<{
          scope: string;
          scopeId: string;
          rules: RoutingPreferenceRule[];
          revision: string;
        }>('/api/routing/preferences' + (params.size ? '?' + params : ''));
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else process.stdout.write(formatPreferencesText(res));
      },
    );

  prefCmd
    .command('set')
    .description('新增或更新一条版本化路由偏好规则')
    .addOption(
      new Option('--action <action>', '规则动作')
        .choices([...routingPreferenceActions])
        .makeOptionMandatory(),
    )
    .option('--id <id>', '可选：更新已有规则 ID')
    .option('--scope <scope>', '作用域类型（默认 workspace）')
    .option('--scope-id <id>', '作用域 ID')
    .option('--role <role>', '限定任务角色')
    .option('--agent <agent>', '限定运行时')
    .option('--provider <provider>', '限定模型通道')
    .option('--model <model>', '限定模型 ID 或别名')
    .option('--effort <effort>', '限定思考深度')
    .option('--note <text>', '规则说明')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        opts: {
          action: RoutingPreferenceAction;
          id?: string;
          scope?: string;
          scopeId?: string;
          role?: string;
          agent?: string;
          provider?: string;
          model?: string;
          effort?: string;
          note?: string;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        const res = await client().requestJson<{ rule: RoutingPreferenceRule; revision: string }>(
          '/api/routing/preferences',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: opts.action,
              ...(opts.id && { id: opts.id }),
              ...(opts.scope && { scope: opts.scope }),
              ...(opts.scopeId && { scopeId: opts.scopeId }),
              ...(opts.role && { role: opts.role }),
              ...(opts.agent && { agent: opts.agent }),
              ...(opts.provider && { provider: opts.provider }),
              ...(opts.model && { model: opts.model }),
              ...(opts.effort && { effort: opts.effort }),
              ...(opts.note && { note: opts.note }),
            }),
          },
        );
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else
          process.stdout.write(
            `Saved [${res.rule.action}] ${res.rule.id} (scope=${res.rule.scope}:${res.rule.scopeId} v${res.rule.version})\n`,
          );
      },
    );

  prefCmd
    .command('delete <id>')
    .description('撤销单条路由偏好规则')
    .option('--json', '输出结构化 JSON')
    .action(async (id: string, opts: { json?: boolean }, cmd: Command) => {
      const res = await client().requestJson<{
        deleted: RoutingPreferenceRule;
        revision: string;
      }>('/api/routing/preferences/' + encodeURIComponent(id), { method: 'DELETE' });
      const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
      if (asJson) output(res);
      else process.stdout.write(`Deleted ${res.deleted.id} (${res.deleted.action})\n`);
    });

  prefCmd
    .command('reset')
    .description('清空当前工作区或指定共享作用域下的全部路由偏好规则')
    .option('--scope <scope>', '作用域类型（默认 workspace）')
    .option('--scope-id <id>', '作用域 ID')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { scope?: string; scopeId?: string; json?: boolean }, cmd: Command) => {
      const res = await client().requestJson<{
        deletedCount: number;
        scope: string;
        scopeId: string;
        revision: string;
      }>('/api/routing/preferences/reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(opts.scope && { scope: opts.scope }),
          ...(opts.scopeId && { scopeId: opts.scopeId }),
        }),
      });
      const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
      if (asJson) output(res);
      else
        process.stdout.write(
          `Reset ${res.scope}:${res.scopeId} (deleted ${res.deletedCount} rules, ${res.revision})\n`,
        );
    });

  routeCmd
    .command('policy')
    .description('查看当前版本化路由策略包加载与校验状态')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: { json?: boolean }) => {
      const res = await client().requestJson<Record<string, unknown>>('/api/routing/policy');
      if (opts.json) output(res);
      else output(res);
    });
}
