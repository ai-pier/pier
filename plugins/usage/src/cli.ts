import { type Command, Option } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { UsageClient } from './client.ts';
import {
  formatBreakdownText,
  formatChannelsText,
  formatDevicesText,
  formatObservabilityText,
  formatSessionsText,
  formatSessionText,
  formatSummaryText,
  formatTimeseriesText,
} from './cli-format.ts';
import {
  USAGE_OBSERVABILITY_MAX_WEEKS,
  USAGE_OBSERVABILITY_MIN_WEEKS,
} from './observability-model.ts';
import { formatCallsCsv, formatSummaryCsv } from './export-format.ts';
import {
  usageExportFormats,
  usageGranularities,
  usageGroupByValues,
  usageRangePresets,
  usageSplitByValues,
  type UsageExportFormat,
  type UsageGranularity,
  type UsageGroupBy,
  type UsageRangePreset,
  type UsageSessionCallItem,
  type UsageSplitBy,
  type UsageSummaryQuery,
  type UsageSummaryResponse,
} from './model.ts';
import { attachQuotaCommand, registerQuotaCli } from './quota-cli.ts';

const cliGroupByChoices = [...usageGroupByValues, 'agent', 'provider'] as const;
const cliSplitByChoices = [...usageSplitByValues, 'agent', 'provider'] as const;

type CliGroupBy = (typeof cliGroupByChoices)[number];
type CliSplitBy = (typeof cliSplitByChoices)[number];

function parsePositiveInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new PierPluginCliError(
      'invalid_argument',
      `Option ${flagName} must be a positive integer, got "${raw}".`,
      { exitCode: 2, recoverable: true },
    );
  }
  return Number(trimmed);
}

function normalizeGroupBy(value: CliGroupBy): UsageGroupBy {
  if (value === 'agent') return 'runtime';
  if (value === 'provider') return 'channel';
  return value;
}

function normalizeSplitBy(value: CliSplitBy): UsageSplitBy {
  if (value === 'agent') return 'runtime';
  if (value === 'provider') return 'channel';
  return value;
}

function resolveWindowOptions(
  since?: string,
  days?: string,
): { range?: UsageRangePreset; since?: string } {
  if (since && days) {
    throw new PierPluginCliError(
      'invalid_argument',
      'Options --days and --since are mutually exclusive.',
      { exitCode: 2, recoverable: true },
    );
  }
  if (days) {
    const count = parsePositiveInt(days, '--days');
    const candidate = `${count}d`;
    if ((usageRangePresets as readonly string[]).includes(candidate)) {
      return { range: candidate as UsageRangePreset };
    }
    return { since: candidate };
  }
  if (!since) return {};
  if ((usageRangePresets as readonly string[]).includes(since)) {
    return { range: since as UsageRangePreset };
  }
  return { since };
}

interface CommonFilterCliOpts {
  days?: string;
  since?: string;
  until?: string;
  tz?: string;
  channel?: string;
  runtime?: string;
  model?: string;
  device?: string;
  project?: string;
  subagents?: boolean;
  refresh?: boolean;
  json?: boolean;
}

function buildFilterQuery(opts: CommonFilterCliOpts): UsageSummaryQuery {
  return {
    ...resolveWindowOptions(opts.since, opts.days),
    ...(opts.until && { until: opts.until }),
    ...(opts.tz && { tz: opts.tz }),
    ...(opts.channel && { channel: opts.channel }),
    ...(opts.runtime && { runtime: opts.runtime }),
    ...(opts.model && { model: opts.model }),
    ...(opts.device && { device: opts.device }),
    ...(opts.project && { project: opts.project }),
    ...(opts.subagents === false && { includeSubagents: false }),
    ...(opts.refresh && { refresh: true }),
  };
}

function addCommonFilterOptions(cmd: Command): Command {
  return cmd
    .option('--days <n>', '最近 N 天（等价于 --since <n>d）')
    .option('--since <window>', '时间窗预设（today/7d/30d/90d/365d/all）或起始时间')
    .option('--until <iso>', '结束时间（ISO 8601）')
    .option('--tz <iana>', '时区（如 Asia/Shanghai、UTC）')
    .option('--channel <id>', '按通道 ID 筛选')
    .option('--runtime <id>', '按运行时 ID 筛选')
    .option('--model <name>', '按模型名称筛选')
    .option('--device <id>', '按设备 ID 筛选（支持 local 表示本机 Hub）')
    .option('--project <key>', '按项目标识筛选')
    .option('--no-subagents', '排除子 Agent 会话用量')
    .option('--refresh', '查询前主动同步在线远端设备增量用量');
}

function mergeSubcommandOpts<T extends object>(
  opts: T,
  cmd: Command,
): T & { subagents?: boolean; json?: boolean; refresh?: boolean; device?: string } {
  const globals = cmd.optsWithGlobals() as Record<string, unknown>;
  const record = opts as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...globals };
  for (const [k, v] of Object.entries(record)) {
    if (v === undefined) continue;
    const ownSource = cmd.getOptionValueSource(k);
    const parentSource = cmd.parent?.getOptionValueSource(k);
    if (ownSource !== 'cli' && parentSource === 'cli' && globals[k] !== undefined) {
      merged[k] = globals[k];
      continue;
    }
    merged[k] = v;
  }
  if (record.subagents === false || globals.subagents === false) {
    merged.subagents = false;
  }
  if (record.json === true || globals.json === true) {
    merged.json = true;
  }
  if (record.refresh === true || globals.refresh === true) {
    merged.refresh = true;
  }
  return merged as T & {
    subagents?: boolean;
    json?: boolean;
    refresh?: boolean;
    device?: string;
  };
}

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new UsageClient(ctx.client() as PierClient);

  const usageCmd = addCommonFilterOptions(
    program
      .command('usage')
      .enablePositionalOptions()
      .description('查看跨设备多通道精确 Token 用量统计与分账报表')
      .addOption(
        new Option('--by <dimension>', '分组维度')
          .choices([...cliGroupByChoices])
          .default('channel'),
      ),
  )
    .option('--limit <n>', '最多返回分组数')
    .option('--json', '输出结构化 JSON')
    .action(async (opts: CommonFilterCliOpts & { by: CliGroupBy; limit?: string }) => {
      const res = await client().summary({
        groupBy: normalizeGroupBy(opts.by),
        ...buildFilterQuery(opts),
        ...(opts.limit && { limit: parsePositiveInt(opts.limit, '--limit') }),
      });
      if (opts.json) output(res);
      else process.stdout.write(formatSummaryText(res));
    });

  addCommonFilterOptions(
    usageCmd
      .command('summary')
      .description('查看指定时间窗的跨设备 Token 用量汇总与分组排行')
      .addOption(
        new Option('--by <dimension>', '分组维度')
          .choices([...cliGroupByChoices])
          .default('channel'),
      ),
  )
    .option('--limit <n>', '最多返回分组数')
    .option('--json', '输出结构化 JSON')
    .action(
      async (rawOpts: CommonFilterCliOpts & { by: CliGroupBy; limit?: string }, cmd: Command) => {
        const opts = mergeSubcommandOpts(rawOpts, cmd);
        const res = await client().summary({
          groupBy: normalizeGroupBy(opts.by),
          ...buildFilterQuery(opts),
          ...(opts.limit && { limit: parsePositiveInt(opts.limit, '--limit') }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatSummaryText(res));
      },
    );

  addCommonFilterOptions(
    usageCmd
      .command('breakdown')
      .description('按模型 / 运行时（agent）/ 通道（provider）/ 设备查看 Token 用量拆分')
      .addOption(
        new Option('--by <dimension>', '拆分维度').choices([...cliGroupByChoices]).default('model'),
      ),
  )
    .option('--limit <n>', '最多返回分组数')
    .option('--json', '输出结构化 JSON')
    .action(
      async (rawOpts: CommonFilterCliOpts & { by: CliGroupBy; limit?: string }, cmd: Command) => {
        const opts = mergeSubcommandOpts(rawOpts, cmd);
        const res = await client().breakdown({
          groupBy: normalizeGroupBy(opts.by),
          ...buildFilterQuery(opts),
          ...(opts.limit && { limit: parsePositiveInt(opts.limit, '--limit') }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatBreakdownText(res));
      },
    );

  usageCmd
    .command('channels')
    .description('查看已配置或活跃的用量统计通道清单及近 30 天用量')
    .option('--device <id>', '按设备 ID 筛选')
    .option('--scope <scope>', '按授权范围筛选')
    .option('--refresh', '查询前同步在线远端设备')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        rawOpts: { device?: string; scope?: string; refresh?: boolean; json?: boolean },
        cmd: Command,
      ) => {
        const opts = mergeSubcommandOpts(rawOpts, cmd);
        const res = await client().channels({
          ...(opts.device && { device: opts.device }),
          ...(opts.scope && { scope: opts.scope }),
          ...(opts.refresh && { refresh: true }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatChannelsText(res));
      },
    );

  addCommonFilterOptions(
    usageCmd
      .command('timeseries')
      .description('查看按天或按小时聚合的 Token 用量时间序列与热力图')
      .addOption(
        new Option('--bucket <granularity>', '聚合时间桶粒度（day|hour|auto）').choices([
          ...usageGranularities,
        ]),
      )
      .addOption(
        new Option('--granularity <granularity>', '聚合粒度（--bucket 别名）').choices([
          ...usageGranularities,
        ]),
      )
      .addOption(
        new Option('--split-by <dimension>', '堆叠拆分维度')
          .choices([...cliSplitByChoices])
          .default('none'),
      )
      .option('--no-heatmap', '不返回 53 周热力图数据'),
  )
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        rawOpts: CommonFilterCliOpts & {
          bucket?: UsageGranularity;
          granularity?: UsageGranularity;
          splitBy?: CliSplitBy;
          heatmap?: boolean;
        },
        cmd: Command,
      ) => {
        const opts = mergeSubcommandOpts(rawOpts, cmd);
        if (opts.bucket && opts.granularity && opts.bucket !== opts.granularity) {
          throw new PierPluginCliError(
            'invalid_argument',
            'Options --bucket and --granularity disagree; pass only one.',
            { exitCode: 2, recoverable: true },
          );
        }
        const granularity = opts.bucket ?? opts.granularity;
        const res = await client().timeseries({
          ...buildFilterQuery(opts),
          ...(granularity && { granularity }),
          ...(opts.splitBy && { splitBy: normalizeSplitBy(opts.splitBy) }),
          ...(opts.heatmap === false && { includeHeatmap: false }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatTimeseriesText(res));
      },
    );

  usageCmd
    .command('devices')
    .description('查看各设备在线状态、联邦同步时间与近 30 天 Token 概览')
    .option('--refresh', '先拉取在线远端设备增量后再输出')
    .option('--json', '输出结构化 JSON')
    .action(async (rawOpts: { refresh?: boolean; json?: boolean }, cmd: Command) => {
      const opts = mergeSubcommandOpts(rawOpts, cmd);
      const res = await client().devices({ ...(opts.refresh && { refresh: true }) });
      if (opts.json) output(res);
      else process.stdout.write(formatDevicesText(res));
    });

  addCommonFilterOptions(
    usageCmd.command('sessions').description('按 Token 用量排行查看会话列表（支持 --device 筛选）'),
  )
    .option('--limit <n>', '最多返回会话数')
    .option('--json', '输出结构化 JSON')
    .action(async (rawOpts: CommonFilterCliOpts & { limit?: string }, cmd: Command) => {
      const opts = mergeSubcommandOpts(rawOpts, cmd);
      const res = await client().sessions({
        ...buildFilterQuery(opts),
        ...(opts.limit && { limit: parsePositiveInt(opts.limit, '--limit') }),
      });
      if (opts.json) output(res);
      else process.stdout.write(formatSessionsText(res));
    });

  usageCmd
    .command('session <sessionId>')
    .description('查看单会话（含可选子 Agent）的分通道与分模型 Token 明细')
    .option('--device <id>', '按设备 ID 筛选')
    .option('--no-subagents', '排除子 Agent 用量')
    .option('--limit <n>', '返回最近调用条数')
    .option('--refresh', '先刷新该设备增量')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        sessionId: string,
        rawOpts: {
          device?: string;
          subagents?: boolean;
          limit?: string;
          refresh?: boolean;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        const opts = mergeSubcommandOpts(rawOpts, cmd);
        const res = await client().session(sessionId, {
          ...(opts.device && { device: opts.device }),
          ...(opts.subagents === false && { includeSubagents: false }),
          ...(opts.limit && { limit: parsePositiveInt(opts.limit, '--limit') }),
          ...(opts.refresh && { refresh: true }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatSessionText(res));
      },
    );

  addCommonFilterOptions(
    usageCmd
      .command('export')
      .description('导出脱敏后的 Token 用量汇总或调用明细（CSV / JSON）')
      .addOption(
        new Option('--format <format>', '导出格式')
          .choices([...usageExportFormats])
          .default('json'),
      )
      .addOption(
        new Option('--view <view>', '导出粒度').choices(['summary', 'calls']).default('summary'),
      )
      .addOption(
        new Option('--by <dimension>', '汇总分组维度')
          .choices([...cliGroupByChoices])
          .default('channel'),
      ),
  ).action(
    async (
      rawOpts: CommonFilterCliOpts & {
        format: UsageExportFormat;
        view: 'summary' | 'calls';
        by: CliGroupBy;
      },
      cmd: Command,
    ) => {
      const opts = mergeSubcommandOpts(rawOpts, cmd);
      const payload = await client().exportJson({
        view: opts.view,
        groupBy: normalizeGroupBy(opts.by),
        ...buildFilterQuery(opts),
      });
      if (opts.format === 'csv') {
        if (opts.view === 'calls') {
          const calls = (payload as { calls?: UsageSessionCallItem[] }).calls ?? [];
          process.stdout.write(formatCallsCsv(calls));
        } else {
          process.stdout.write(formatSummaryCsv(payload as UsageSummaryResponse));
        }
      } else {
        output(payload);
      }
    },
  );

  usageCmd
    .command('rescan')
    .description('触发本机与在线远端设备的用量增量重扫与联邦同步（加 --full 全量重扫，仅管理员）')
    .option('--full', '重置水位线并全量重扫')
    .option('--device <id>', '仅重扫/同步指定设备')
    .action(async (rawOpts: { full?: boolean; device?: string }, cmd: Command) => {
      const opts = mergeSubcommandOpts(rawOpts, cmd);
      output(
        await client().rescan({
          full: Boolean(opts.full),
          ...(opts.device && { deviceId: opts.device }),
        }),
      );
    });

  usageCmd
    .command('observability')
    .description('查看按周缓存命中率、单次输入效率与通道×模型跨通道对照')
    .option(
      '--weeks <n>',
      `统计周数（${USAGE_OBSERVABILITY_MIN_WEEKS}..${USAGE_OBSERVABILITY_MAX_WEEKS}，默认 8）`,
    )
    .option('--tz <iana>', '时区（如 Asia/Shanghai、UTC）')
    .option('--device <id>', '按设备 ID 筛选（支持 local 表示本机 Hub）')
    .option('--runtime <id>', '按运行时 ID 筛选')
    .option('--channel <id>', '按通道 ID 筛选')
    .option('--model <name>', '按模型名称筛选')
    .option('--no-subagents', '排除子 Agent 会话用量')
    .option('--refresh', '查询前主动同步在线远端设备增量用量')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        rawOpts: {
          weeks?: string;
          tz?: string;
          device?: string;
          runtime?: string;
          channel?: string;
          model?: string;
          subagents?: boolean;
          refresh?: boolean;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        const opts = mergeSubcommandOpts(rawOpts, cmd);
        let weeks: number | undefined;
        if (opts.weeks !== undefined) {
          const parsed = parsePositiveInt(opts.weeks, '--weeks');
          if (parsed < USAGE_OBSERVABILITY_MIN_WEEKS || parsed > USAGE_OBSERVABILITY_MAX_WEEKS) {
            throw new PierPluginCliError(
              'invalid_argument',
              `Option --weeks must be between ${USAGE_OBSERVABILITY_MIN_WEEKS} and ${USAGE_OBSERVABILITY_MAX_WEEKS}, got "${opts.weeks}".`,
              { exitCode: 2, recoverable: true },
            );
          }
          weeks = parsed;
        }
        const res = await client().observability({
          ...(weeks !== undefined && { weeks }),
          ...(opts.tz && { tz: opts.tz }),
          ...(opts.device && { device: opts.device }),
          ...(opts.runtime && { runtime: opts.runtime }),
          ...(opts.channel && { channel: opts.channel }),
          ...(opts.model && { model: opts.model }),
          ...(opts.subagents === false && { includeSubagents: false }),
          ...(opts.refresh && { refresh: true }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatObservabilityText(res));
      },
    );

  attachQuotaCommand(usageCmd, ctx);
  registerQuotaCli(ctx);
}
