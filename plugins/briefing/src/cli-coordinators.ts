import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { BriefingClient } from './client.ts';
import {
  briefingCoordinatorScopeKinds,
  formatCoordinatorScopeLabel,
  type BriefingCoordinatorCreateInput,
  type BriefingCoordinatorPatch,
  type BriefingCoordinatorScope,
  type BriefingCoordinatorScopeKind,
} from './model.ts';

export interface CoordinatorCliHelpers {
  createClient: (ctx: PierPluginCliContext) => BriefingClient;
  emitResult: (
    ctx: PierPluginCliContext,
    program: Command,
    opts: { json?: boolean },
    data: unknown,
    humanText: string,
  ) => void;
  parseBool: (raw: string, flag: string) => boolean;
  parseIntOpt: (raw: string, flag: string) => number;
}

interface CoordinatorFlagOpts {
  name?: string;
  enabled?: string;
  scope?: string;
  groups?: string;
  includeDescendants?: string;
  session?: string;
  deterministicOnly?: string;
  debounce?: string;
  maxWait?: string;
  maxBatch?: string;
  allowAutoReply?: string;
  morning?: string;
  morningTime?: string;
  evening?: string;
  eveningTime?: string;
  cron?: string;
  timezone?: string;
  notify?: string;
  prompt?: string;
  resetPrompt?: boolean;
  setDefault?: boolean;
  json?: boolean;
}

function parseScopeFromOpts(
  opts: CoordinatorFlagOpts,
  parseBool: (raw: string, flag: string) => boolean,
): BriefingCoordinatorScope | undefined {
  if (!opts.scope && opts.groups === undefined && opts.includeDescendants === undefined) {
    return undefined;
  }
  const kind = (opts.scope?.trim() || 'groups') as BriefingCoordinatorScopeKind;
  if (!briefingCoordinatorScopeKinds.includes(kind)) {
    throw new PierPluginCliError(
      'invalid_argument',
      `--scope must be one of ${briefingCoordinatorScopeKinds.join('|')}, got: ${kind}`,
      { exitCode: 2, recoverable: true },
    );
  }
  if (kind !== 'groups') return { kind };
  const groupIds = (opts.groups ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const includeDescendants =
    opts.includeDescendants !== undefined
      ? parseBool(opts.includeDescendants, '--include-descendants')
      : true;
  return { kind: 'groups', groupIds, includeDescendants };
}

function buildCoordinatorPayload(
  opts: CoordinatorFlagOpts,
  helpers: CoordinatorCliHelpers,
): BriefingCoordinatorPatch {
  const payload: BriefingCoordinatorPatch = {};
  if (opts.name !== undefined) payload.name = opts.name;
  if (opts.enabled !== undefined) payload.enabled = helpers.parseBool(opts.enabled, '--enabled');
  const scope = parseScopeFromOpts(opts, helpers.parseBool);
  if (scope) payload.scope = scope;
  if (opts.session !== undefined) {
    payload.coordinatorSessionId = opts.session.trim() ? opts.session.trim() : null;
  }
  if (opts.deterministicOnly !== undefined) {
    payload.deterministicOnly = helpers.parseBool(opts.deterministicOnly, '--deterministic-only');
  }
  if (opts.debounce !== undefined) {
    payload.debounceSeconds = helpers.parseIntOpt(opts.debounce, '--debounce');
  }
  if (opts.maxWait !== undefined) {
    payload.maxWaitSeconds = helpers.parseIntOpt(opts.maxWait, '--max-wait');
  }
  if (opts.maxBatch !== undefined) {
    payload.maxBatchSize = helpers.parseIntOpt(opts.maxBatch, '--max-batch');
  }
  if (opts.allowAutoReply !== undefined) {
    payload.allowAutoReply = helpers.parseBool(opts.allowAutoReply, '--allow-auto-reply');
  }
  if (opts.morning !== undefined) {
    payload.morningEnabled = helpers.parseBool(opts.morning, '--morning');
  }
  if (opts.morningTime !== undefined) payload.morningTime = opts.morningTime;
  if (opts.evening !== undefined) {
    payload.eveningEnabled = helpers.parseBool(opts.evening, '--evening');
  }
  if (opts.eveningTime !== undefined) payload.eveningTime = opts.eveningTime;
  if (opts.cron !== undefined) payload.customCron = opts.cron.trim() ? opts.cron.trim() : null;
  if (opts.timezone !== undefined) payload.timezone = opts.timezone;
  if (opts.notify !== undefined) {
    payload.notifyDigestEnabled = helpers.parseBool(opts.notify, '--notify');
  }
  if (opts.prompt !== undefined) payload.defaultPrompt = opts.prompt;
  if (opts.resetPrompt) payload.resetPrompt = true;
  if (opts.setDefault) payload.setAsDefault = true;
  return payload;
}

function attachCoordinatorFlags(cmd: Command): Command {
  return cmd
    .option('--name <name>', '总控实例名称')
    .option('--enabled <bool>', '是否启用（true|false）')
    .option('--scope <kind>', `管辖作用域（${briefingCoordinatorScopeKinds.join('|')}）`)
    .option('--groups <csv>', '当 scope=groups 时指定分组/事项 ID（逗号分隔）')
    .option('--include-descendants <bool>', '是否包含子分组/子事项（默认 true）')
    .option('--session <sessionId>', '绑定总控会话 ID（传空字符串解绑）')
    .option('--deterministic-only <bool>', '是否开启仅确定性队列（0 模型）模式')
    .option('--debounce <seconds>', '静默防抖秒数（0 表示关闭）')
    .option('--max-wait <seconds>', '合批最大等待秒数（5-600）')
    .option('--max-batch <count>', '单批最大条数（1-30）')
    .option('--allow-auto-reply <bool>', '是否允许分拣会话按策略记忆授权自动代回（默认 false）')
    .option('--morning <bool>', '是否开启每日早上定时整理')
    .option('--morning-time <hhmm>', '每日早上整理时间（HH:MM）')
    .option('--evening <bool>', '是否开启每日晚上定时整理')
    .option('--evening-time <hhmm>', '每日晚上整理时间（HH:MM）')
    .option('--cron <expr>', '自定义 5 段 Cron 表达式（传空字符串清除）')
    .option('--timezone <tz>', 'IANA 时区（如 Asia/Shanghai）')
    .option('--notify <bool>', '早晚定时整理有待拍板项时是否发出摘要通知事件')
    .option('--prompt <text>', '自定义默认行为提示词')
    .option('--set-default', '设为默认总控实例')
    .option('--json', '以 JSON 格式输出');
}

export function registerCoordinatorAndOnboardingCli(
  ctx: PierPluginCliContext,
  program: Command,
  briefing: Command,
  helpers: CoordinatorCliHelpers,
): void {
  const coordinator = briefing.command('coordinator').description('多实例总控管理');

  coordinator
    .command('list')
    .description('列出当前全部总控实例')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { json?: boolean }) => {
      const data = await helpers.createClient(ctx).listCoordinators();
      const text =
        data.coordinators.length === 0
          ? '当前尚未创建任何总控实例（0 Token 确定性底座照常工作）。'
          : data.coordinators
              .map(
                (c) =>
                  `${c.id} | ${c.name} | ${c.enabled ? '启用' : '停用'} | 作用域=${formatCoordinatorScopeLabel(c.scope, false)} | 会话=${c.coordinatorSessionId ?? '未绑定'}`,
              )
              .join('\n');
      helpers.emitResult(ctx, program, opts, data, text);
    });

  coordinator
    .command('show <id>')
    .description('查看单个总控实例详情')
    .option('--json', '以 JSON 格式输出')
    .action(async (id: string, opts: { json?: boolean }) => {
      const data = await helpers.createClient(ctx).getCoordinator(id);
      helpers.emitResult(ctx, program, opts, data, JSON.stringify(data.coordinator, null, 2));
    });

  attachCoordinatorFlags(
    coordinator.command('create').description('新建一个总控实例（可选同时绑定或按作用域分管）'),
  ).action(async (opts: CoordinatorFlagOpts) => {
    const payload = buildCoordinatorPayload(opts, helpers) as BriefingCoordinatorCreateInput;
    const data = await helpers.createClient(ctx).createCoordinatorInstance(payload);
    helpers.emitResult(
      ctx,
      program,
      opts,
      data,
      `已创建总控实例 ${data.coordinator.id}（${data.coordinator.name}，作用域=${formatCoordinatorScopeLabel(data.coordinator.scope, false)}）`,
    );
  });

  attachCoordinatorFlags(
    coordinator
      .command('update <id>')
      .description('更新指定总控实例的名称、启停状态、作用域、会话绑定、定时或提示词')
      .option('--reset-prompt', '重置为内置默认行为提示词'),
  ).action(async (id: string, opts: CoordinatorFlagOpts) => {
    const payload = buildCoordinatorPayload(opts, helpers);
    const data = await helpers.createClient(ctx).updateCoordinatorInstance(id, payload);
    helpers.emitResult(
      ctx,
      program,
      opts,
      data,
      `已更新总控实例 ${data.coordinator.id}（${data.coordinator.name}）`,
    );
  });

  coordinator
    .command('delete <id>')
    .description('删除指定总控实例及其隔离数据（不影响确定性待办底座）')
    .option('--json', '以 JSON 格式输出')
    .action(async (id: string, opts: { json?: boolean }) => {
      const data = await helpers.createClient(ctx).deleteCoordinatorInstance(id);
      helpers.emitResult(
        ctx,
        program,
        opts,
        data,
        data.deleted ? `已删除总控实例 ${id}` : `总控实例 ${id} 不存在`,
      );
    });

  coordinator
    .command('create-session')
    .description('一键创建并绑定新的总控标准会话到指定或默认总控实例')
    .requiredOption('--agent <agent>', '运行时 Agent（如 codex / claude）')
    .requiredOption('--cwd <cwd>', '工作目录')
    .option('--coordinator <id>', '目标总控实例 ID')
    .option('--device <deviceId>', '目标设备 ID')
    .option('--initial-text <text>', '自定义初始化开场词')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (opts: {
        agent: string;
        cwd: string;
        coordinator?: string;
        device?: string;
        initialText?: string;
        json?: boolean;
      }) => {
        const data = await helpers.createClient(ctx).createCoordinator({
          ...(opts.coordinator && { coordinatorId: opts.coordinator }),
          agent: opts.agent,
          cwd: opts.cwd,
          ...(opts.device && { deviceId: opts.device }),
          ...(opts.initialText && { initialText: opts.initialText }),
        });
        helpers.emitResult(
          ctx,
          program,
          opts,
          data,
          `已创建并绑定总控会话 ${data.sessionId}（实例 ${data.coordinator.id}）`,
        );
      },
    );

  const onboarding = briefing.command('onboarding').description('总览渐进引导与积压提醒管理');
  onboarding
    .command('activate')
    .description('一键开启主导航「总览」入口（0 Token 确定性模式，不强制创建 AI 总控）')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { json?: boolean }) => {
      const data = await helpers.createClient(ctx).activateOverview();
      helpers.emitResult(ctx, program, opts, data, '已开启主导航「总览」入口。');
    });

  onboarding
    .command('dismiss')
    .description('静音侧栏「总览」积压超时轻提示（刷新不复弹）')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { json?: boolean }) => {
      const data = await helpers.createClient(ctx).dismissOnboardingHint();
      helpers.emitResult(ctx, program, opts, data, '已静音「总览」积压轻提示。');
    });

  onboarding
    .command('reset-hint')
    .description('恢复「总览」积压超时轻提示（清除静音状态）')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { json?: boolean }) => {
      const data = await helpers.createClient(ctx).resetOnboardingHint();
      helpers.emitResult(ctx, program, opts, data, '已恢复「总览」积压轻提示。');
    });

  briefing
    .command('visibility')
    .description('零重启切换主导航「总览」入口显隐')
    .option('--show', '在主导航中显示「总览」入口')
    .option('--hide', '从主导航中隐藏「总览」入口')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { show?: boolean; hide?: boolean; json?: boolean }) => {
      if (Boolean(opts.show) === Boolean(opts.hide)) {
        throw new PierPluginCliError(
          'invalid_argument',
          'Please specify exactly one of --show or --hide.',
          { exitCode: 2, recoverable: true },
        );
      }
      const enabled = Boolean(opts.show);
      const data = await helpers.createClient(ctx).setOverviewVisibility(enabled);
      helpers.emitResult(
        ctx,
        program,
        opts,
        data,
        enabled ? '已显示主导航「总览」入口。' : '已隐藏主导航「总览」入口。',
      );
    });
}
