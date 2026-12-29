import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { BriefingClient } from './client.ts';
import { registerCoordinatorAndOnboardingCli } from './cli-coordinators.ts';
import { registerRulesAndFlushCli } from './cli-rules.ts';
import {
  briefingBuckets,
  briefingPriorities,
  briefingSources,
  type BriefingConfigPatch,
  type BriefingPriority,
  type BriefingSource,
} from './model.ts';

function parseBool(raw: string, flag: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
  if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
  throw new PierPluginCliError(
    'invalid_argument',
    `${flag} must be boolean (true/false), got: ${raw}`,
    {
      exitCode: 2,
      recoverable: true,
    },
  );
}

export function parseIntOpt(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new PierPluginCliError('invalid_argument', `${flag} must be a non-negative integer`, {
      exitCode: 2,
      recoverable: true,
    });
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new PierPluginCliError('invalid_argument', `${flag} must be a non-negative integer`, {
      exitCode: 2,
      recoverable: true,
    });
  }
  return n;
}

function createClient(ctx: PierPluginCliContext): BriefingClient {
  return new BriefingClient(ctx.client() as Pick<PierClient, 'requestJson'>);
}

function emitResult(
  ctx: PierPluginCliContext,
  program: Command,
  opts: { json?: boolean },
  data: unknown,
  humanText: string,
): void {
  const globalJson = Boolean((program.opts() as { json?: boolean }).json);
  if (opts.json || globalJson) {
    ctx.output(data);
    return;
  }
  process.stdout.write(humanText + '\n');
}

export function registerCli(ctx: PierPluginCliContext): void {
  const program = ctx.program as Command;
  const briefing = program
    .command('briefing')
    .description('总览（Overview）与多实例总控管理（@ai-pier/plugin-briefing）');

  briefing
    .command('status')
    .description('查看总览状态、入口显隐、多总控实例、积压提醒与下次定时计划')
    .option('--coordinator <id>', '按指定总控实例 ID 查看状态')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { coordinator?: string; json?: boolean }) => {
      const data = await createClient(ctx).status(opts.coordinator);
      const enabledCount = data.coordinators.filter((c) => c.enabled).length;
      const lines = [
        `总览主导航入口: ${data.overviewEnabled ? '已开启' : '已隐藏（可 pier briefing visibility --show 开启）'}`,
        `收件箱统计: 🔴待我处理 ${data.counts.actionNeeded} / 🟡待过目 ${data.counts.review} / ⚪已过滤 ${data.counts.filtered} / 🤖已代办 ${data.counts.autoHandled} / 排队分拣 ${data.queue.queuedCount}`,
        `总控实例: ${data.coordinators.length} 个（已启用 ${enabledCount} 个）${data.activeCoordinatorId ? ` | 当前=${data.activeCoordinatorId}` : ''}`,
        `队列状态: ${data.queue.state}（防抖 ${data.queue.debounceSeconds}s / 最大等待 ${data.queue.maxWaitSeconds}s / 批量上限 ${data.queue.maxBatchSize}）`,
        `总控会话: ${data.config.coordinatorSessionId ?? '未绑定'}`,
        `最近分拣状态: ${data.digest.status}${data.digest.lastRunAt ? ` @ ${data.digest.lastRunAt}` : ''}${data.digest.lastError ? ` | 错误: ${data.digest.lastError}` : ''}`,
      ];
      emitResult(ctx, program, opts, data, lines.join('\n'));
    });

  briefing
    .command('list')
    .description('列出总览待处理队列条目')
    .option('--coordinator <id>', '按指定总控实例作用域过滤')
    .option('--status <status>', '状态过滤（open,snoozed,resolved,dismissed,all）', 'open,snoozed')
    .option('--bucket <bucket>', `分类桶过滤（${briefingBuckets.join('|')}|all）`)
    .option('--priority <priority>', `优先级过滤（${briefingPriorities.join('|')}）`)
    .option('--source <source>', `来源过滤（${briefingSources.join('|')}）`)
    .option('--group <groupId>', '按所属分组/事项 ID 过滤')
    .option('--session <sessionId>', '按会话 ID 过滤')
    .option('--limit <n>', '最大返回条数', '50')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (opts: {
        coordinator?: string;
        status?: string;
        bucket?: string;
        priority?: string;
        source?: string;
        group?: string;
        session?: string;
        limit?: string;
        json?: boolean;
      }) => {
        if (opts.priority && !briefingPriorities.includes(opts.priority as BriefingPriority)) {
          throw new PierPluginCliError(
            'invalid_argument',
            `Unsupported priority: ${opts.priority}`,
            { exitCode: 2 },
          );
        }
        if (opts.source && !briefingSources.includes(opts.source as BriefingSource)) {
          throw new PierPluginCliError('invalid_argument', `Unsupported source: ${opts.source}`, {
            exitCode: 2,
          });
        }
        const data = await createClient(ctx).listItems({
          coordinatorId: opts.coordinator,
          bucket: opts.bucket,
          status: opts.status,
          priority: opts.priority as BriefingPriority | undefined,
          source: opts.source as BriefingSource | undefined,
          groupId: opts.group,
          sessionId: opts.session,
          limit: opts.limit ? parseIntOpt(opts.limit, '--limit') : 50,
        });
        const text =
          data.items.length === 0
            ? '当前无待处理条目。'
            : data.items
                .map(
                  (item) =>
                    `[${item.priority}/${item.source}/${item.status}] ${item.id} | ${item.title} (${item.sessionTitle})`,
                )
                .join('\n');
        emitResult(ctx, program, opts, data, text);
      },
    );

  briefing
    .command('upsert')
    .description('写入或更新一条总控归纳条目')
    .option('--coordinator <id>', '目标总控实例 ID')
    .requiredOption('--key <dedupeKey>', '去重键')
    .requiredOption('--session <sessionId>', '目标会话 ID')
    .requiredOption('--priority <priority>', `优先级（${briefingPriorities.join('|')}）`)
    .requiredOption('--title <title>', '标题')
    .requiredOption('--summary <summary>', '摘要')
    .option('--reason <reason>', '原因标签', 'coordinator_digest')
    .option('--options <csv>', '建议选项（逗号分隔）')
    .option('--action <text>', '推荐动作')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (opts: {
        coordinator?: string;
        key: string;
        session: string;
        priority: string;
        title: string;
        summary: string;
        reason?: string;
        options?: string;
        action?: string;
        json?: boolean;
      }) => {
        const data = await createClient(ctx).upsertItem({
          ...(opts.coordinator && { coordinatorId: opts.coordinator }),
          dedupeKey: opts.key,
          sessionId: opts.session,
          priority: opts.priority as BriefingPriority,
          reason: opts.reason,
          title: opts.title,
          summary: opts.summary,
          ...(opts.options && {
            suggestedOptions: opts.options
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          }),
          ...(opts.action && { recommendedAction: opts.action }),
        });
        emitResult(ctx, program, opts, data, `已写入条目 ${data.item.id}: ${data.item.title}`);
      },
    );

  briefing
    .command('reply <id> <text>')
    .description('原地快捷回复待办卡片目标会话并自动消单')
    .option('--request-id <requestId>', '幂等请求 ID')
    .option('--json', '以 JSON 格式输出')
    .action(async (id: string, text: string, opts: { requestId?: string; json?: boolean }) => {
      const data = await createClient(ctx).replyItem(id, text, opts.requestId);
      emitResult(
        ctx,
        program,
        opts,
        data,
        `已发送回复到 ${data.item.sessionId} 并自动消单（requestId=${data.requestId}）。`,
      );
    });

  briefing
    .command('resolve <id>')
    .description('将待办条目标记为已处理')
    .option('--note <note>', '处理备注')
    .option('--json', '以 JSON 格式输出')
    .action(async (id: string, opts: { note?: string; json?: boolean }) => {
      const data = await createClient(ctx).resolveItem(id, opts.note);
      emitResult(ctx, program, opts, data, `已消单: ${data.item.id} (${data.item.title})`);
    });

  briefing
    .command('snooze <id>')
    .description('暂缓待办条目')
    .option('--minutes <n>', '暂缓分钟数（默认 30）')
    .option('--until <iso>', '暂缓至指定 ISO 时间')
    .option('--json', '以 JSON 格式输出')
    .action(async (id: string, opts: { minutes?: string; until?: string; json?: boolean }) => {
      const data = await createClient(ctx).snoozeItem(id, {
        ...(opts.until
          ? { until: opts.until }
          : { minutes: opts.minutes ? parseIntOpt(opts.minutes, '--minutes') : 30 }),
      });
      emitResult(
        ctx,
        program,
        opts,
        data,
        `已暂缓至 ${data.item.snoozedUntil}: ${data.item.title}`,
      );
    });

  briefing
    .command('dismiss <id>')
    .description('忽略/已阅待办条目')
    .option('--json', '以 JSON 格式输出')
    .action(async (id: string, opts: { json?: boolean }) => {
      const data = await createClient(ctx).dismissItem(id);
      emitResult(ctx, program, opts, data, `已忽略: ${data.item.id} (${data.item.title})`);
    });

  briefing
    .command('digest')
    .description('手动触发一次总览整理（立即整理）')
    .option('--coordinator <id>', '目标总控实例 ID')
    .option('--no-force', '仅当存在新缓冲或待办时执行')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { coordinator?: string; force: boolean; json?: boolean }) => {
      const data = await createClient(ctx).triggerDigest(opts.force, opts.coordinator);
      const text = data.ok
        ? `整理完成（trigger=${data.trigger}, deterministicOnly=${data.deterministicOnly}, items=${data.persistedItemsCount}, consumed=${data.consumedBufferCount}）`
        : `整理失败（${data.errorCode ?? 'error'}）：${data.error ?? '未知错误'}`;
      emitResult(ctx, program, opts, data, text);
    });

  briefing
    .command('chat <text>')
    .description('向总控会话发送一句话批量批示')
    .option('--coordinator <id>', '目标总控实例 ID')
    .option('--request-id <requestId>', '幂等请求 ID')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (text: string, opts: { coordinator?: string; requestId?: string; json?: boolean }) => {
        const data = await createClient(ctx).coordinatorChat(text, {
          ...(opts.coordinator && { coordinatorId: opts.coordinator }),
          ...(opts.requestId && { requestId: opts.requestId }),
        });
        emitResult(
          ctx,
          program,
          opts,
          data,
          `已发送批示至总控会话 ${data.sessionId}（requestId=${data.requestId}）。`,
        );
      },
    );

  registerCoordinatorAndOnboardingCli(ctx, program, briefing, {
    createClient,
    emitResult,
    parseBool,
    parseIntOpt,
  });

  registerRulesAndFlushCli(ctx, program, briefing, {
    createClient,
    emitResult,
    parseBool,
    parseIntOpt,
  });

  const configCmd = briefing.command('config').description('查看或修改总览与总控配置');
  configCmd
    .command('get')
    .description('读取当前配置与默认提示词')
    .option('--coordinator <id>', '目标总控实例 ID')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { coordinator?: string; json?: boolean }) => {
      const data = await createClient(ctx).getConfig(opts.coordinator);
      emitResult(ctx, program, opts, data, JSON.stringify(data.config, null, 2));
    });

  configCmd
    .command('set')
    .description('更新总控绑定、0 模型开关、防抖、早晚定时、自定义 Cron 或默认提示词')
    .option('--coordinator <id>', '目标总控实例 ID')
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
    .option('--reset-prompt', '重置为内置默认行为提示词')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (opts: {
        coordinator?: string;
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
        json?: boolean;
      }) => {
        const patch: BriefingConfigPatch = {};
        if (opts.coordinator) patch.coordinatorId = opts.coordinator;
        if (opts.session !== undefined) {
          patch.coordinatorSessionId = opts.session.trim() ? opts.session.trim() : null;
        }
        if (opts.deterministicOnly !== undefined) {
          patch.deterministicOnly = parseBool(opts.deterministicOnly, '--deterministic-only');
        }
        if (opts.debounce !== undefined) {
          patch.debounceSeconds = parseIntOpt(opts.debounce, '--debounce');
        }
        if (opts.maxWait !== undefined) {
          patch.maxWaitSeconds = parseIntOpt(opts.maxWait, '--max-wait');
        }
        if (opts.maxBatch !== undefined) {
          patch.maxBatchSize = parseIntOpt(opts.maxBatch, '--max-batch');
        }
        if (opts.allowAutoReply !== undefined) {
          patch.allowAutoReply = parseBool(opts.allowAutoReply, '--allow-auto-reply');
        }
        if (opts.morning !== undefined) patch.morningEnabled = parseBool(opts.morning, '--morning');
        if (opts.morningTime !== undefined) patch.morningTime = opts.morningTime;
        if (opts.evening !== undefined) patch.eveningEnabled = parseBool(opts.evening, '--evening');
        if (opts.eveningTime !== undefined) patch.eveningTime = opts.eveningTime;
        if (opts.cron !== undefined) patch.customCron = opts.cron.trim() ? opts.cron.trim() : null;
        if (opts.timezone !== undefined) patch.timezone = opts.timezone;
        if (opts.notify !== undefined) {
          patch.notifyDigestEnabled = parseBool(opts.notify, '--notify');
        }
        if (opts.prompt !== undefined) patch.defaultPrompt = opts.prompt;
        if (opts.resetPrompt) patch.resetPrompt = true;

        const data = await createClient(ctx).updateConfig(patch);
        emitResult(ctx, program, opts, data, '已更新总览配置。');
      },
    );

  const memoryCmd = briefing.command('memory').description('管理总控持久化策略记忆');
  memoryCmd
    .command('list')
    .description('列出全部策略记忆')
    .option('--coordinator <id>', '目标总控实例 ID')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { coordinator?: string; json?: boolean }) => {
      const data = await createClient(ctx).listMemories(opts.coordinator);
      const text =
        data.memories.length === 0
          ? '暂无总控策略记忆。'
          : data.memories.map((m) => `[${m.key}] ${m.title}: ${m.content}`).join('\n');
      emitResult(ctx, program, opts, data, text);
    });

  memoryCmd
    .command('upsert <key>')
    .alias('set')
    .description('新增或更新一条总控策略记忆')
    .option('--coordinator <id>', '目标总控实例 ID')
    .requiredOption('--title <title>', '策略标题')
    .requiredOption('--content <content>', '策略内容')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (
        key: string,
        opts: { coordinator?: string; title: string; content: string; json?: boolean },
      ) => {
        const data = await createClient(ctx).upsertMemory(key, {
          ...(opts.coordinator && { coordinatorId: opts.coordinator }),
          title: opts.title,
          content: opts.content,
        });
        emitResult(
          ctx,
          program,
          opts,
          data,
          `已保存策略记忆 [${data.memory.key}] ${data.memory.title}`,
        );
      },
    );

  memoryCmd
    .command('delete <key>')
    .description('删除一条总控策略记忆')
    .option('--coordinator <id>', '目标总控实例 ID')
    .option('--json', '以 JSON 格式输出')
    .action(async (key: string, opts: { coordinator?: string; json?: boolean }) => {
      const data = await createClient(ctx).deleteMemory(key, opts.coordinator);
      emitResult(
        ctx,
        program,
        opts,
        data,
        data.deleted ? `已删除策略记忆 ${key}` : `策略记忆 ${key} 不存在`,
      );
    });

  briefing
    .command('audits')
    .description('查看总控已代办审计记录')
    .option('--coordinator <id>', '目标总控实例 ID')
    .option('--limit <n>', '最大返回条数', '50')
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { coordinator?: string; limit?: string; json?: boolean }) => {
      const limit = opts.limit ? parseIntOpt(opts.limit, '--limit') : 50;
      const data = await createClient(ctx).listAudits(limit, opts.coordinator);
      const text =
        data.audits.length === 0
          ? '暂无总控已代办记录。'
          : data.audits.map((a) => `[${a.createdAt}] ${a.action}: ${a.summary}`).join('\n');
      emitResult(ctx, program, opts, data, text);
    });

  briefing
    .command('audit-add')
    .description('写入一条总控已代办审计记录')
    .option('--coordinator <id>', '目标总控实例 ID')
    .requiredOption('--action <action>', '动作类型')
    .requiredOption('--summary <summary>', '代办说明')
    .option('--session <sessionId>', '关联会话 ID')
    .option('--request-id <requestId>', '关联请求 ID')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (opts: {
        coordinator?: string;
        action: string;
        summary: string;
        session?: string;
        requestId?: string;
        json?: boolean;
      }) => {
        const data = await createClient(ctx).recordAudit({
          ...(opts.coordinator && { coordinatorId: opts.coordinator }),
          action: opts.action,
          summary: opts.summary,
          ...(opts.session && { sessionId: opts.session }),
          ...(opts.requestId && { requestId: opts.requestId }),
        });
        emitResult(ctx, program, opts, data, `已记录代办审计: ${data.audit.id}`);
      },
    );
}
