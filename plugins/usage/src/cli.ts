import { type Command, Option } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { UsageClient } from './client.ts';
import { formatCallsCsv, formatSummaryCsv } from './export-format.ts';
import {
  usageExportFormats,
  usageGroupByValues,
  usageRangePresets,
  type UsageExportFormat,
  type UsageGroupBy,
  type UsageRangePreset,
  type UsageSessionCallItem,
  type UsageSessionResponse,
  type UsageSummaryResponse,
} from './model.ts';

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatPercent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  const formatRow = (cols: string[]) =>
    cols.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  return [formatRow(headers), sep, ...rows.map(formatRow)].join('\n');
}

function formatSummaryText(summary: UsageSummaryResponse): string {
  const lines: string[] = [];
  const t = summary.totals;
  lines.push(
    `AI Pier Usage (${summary.range.preset ?? `${summary.range.since}..${summary.range.until}`} · ${summary.range.tz})`,
  );
  lines.push(
    `Total: ${formatCompactTokens(t.totalTokens)}  |  Input: ${formatCompactTokens(t.inputTokens)}  |  Output: ${formatCompactTokens(t.outputTokens)}  |  Cache Read: ${formatCompactTokens(t.cacheReadTokens)} (${formatPercent(t.cacheHitRate)})  |  Calls: ${t.callCount}  |  Exact: ${formatPercent(t.exactRatio)}`,
  );
  lines.push('');
  if (summary.groups.length === 0) {
    lines.push('No usage records found in this window.');
  } else {
    lines.push(
      renderTable(
        [
          summary.groupBy.toUpperCase(),
          'TOTAL',
          'SHARE',
          'INPUT',
          'OUTPUT',
          'CACHE_R',
          'CACHE_W',
          'HIT%',
          'CALLS',
        ],
        summary.groups.map((g) => [
          g.label !== g.key ? `${g.label} (${g.key})` : g.key,
          formatCompactTokens(g.metrics.totalTokens),
          formatPercent(g.share),
          formatCompactTokens(g.metrics.inputTokens),
          formatCompactTokens(g.metrics.outputTokens),
          formatCompactTokens(g.metrics.cacheReadTokens),
          formatCompactTokens(g.metrics.cacheWriteTokens),
          formatPercent(g.metrics.cacheHitRate),
          String(g.metrics.callCount),
        ]),
      ),
    );
  }
  return lines.join('\n') + '\n';
}

function formatSessionText(data: UsageSessionResponse): string {
  const lines: string[] = [];
  const t = data.totals;
  lines.push(`Session: ${data.sessionId}`);
  lines.push(
    `Total: ${formatCompactTokens(t.totalTokens)}  |  Input: ${formatCompactTokens(t.inputTokens)}  |  Output: ${formatCompactTokens(t.outputTokens)}  |  Cache Hit: ${formatPercent(t.cacheHitRate)}  |  Calls: ${t.callCount}  |  Subagents: ${data.subagentCount}`,
  );
  if (data.byChannel.length > 0) {
    lines.push('');
    lines.push(
      renderTable(
        ['CHANNEL', 'TOTAL', 'INPUT', 'OUTPUT', 'CACHE_R', 'HIT%', 'CALLS'],
        data.byChannel.map((c) => [
          c.label !== c.channelId ? `${c.label} (${c.channelId})` : c.channelId,
          formatCompactTokens(c.metrics.totalTokens),
          formatCompactTokens(c.metrics.inputTokens),
          formatCompactTokens(c.metrics.outputTokens),
          formatCompactTokens(c.metrics.cacheReadTokens),
          formatPercent(c.metrics.cacheHitRate),
          String(c.metrics.callCount),
        ]),
      ),
    );
  }
  return lines.join('\n') + '\n';
}

function resolveRangeOrSince(since?: string): { range?: UsageRangePreset; since?: string } {
  if (!since) return {};
  if ((usageRangePresets as readonly string[]).includes(since)) {
    return { range: since as UsageRangePreset };
  }
  return { since };
}

export function registerCli(ctx: PierPluginCliContext) {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new UsageClient(ctx.client() as PierClient);

  const usageCmd = program
    .command('usage')
    .description('查看多通道精确 Token 用量统计与分账报表')
    .addOption(
      new Option('--by <dimension>', '分组维度')
        .choices([...usageGroupByValues])
        .default('channel'),
    )
    .option('--since <window>', '时间窗预设（today/7d/30d/90d/365d/all）或起始时间')
    .option('--until <iso>', '结束时间（ISO 8601）')
    .option('--tz <iana>', '时区（如 Asia/Shanghai、UTC）')
    .option('--channel <id>', '按通道 ID 筛选')
    .option('--runtime <id>', '按运行时 ID 筛选')
    .option('--model <name>', '按模型名称筛选')
    .option('--device <id>', '按设备 ID 筛选')
    .option('--project <key>', '按项目标识筛选')
    .option('--no-subagents', '排除子 Agent 会话用量')
    .option('--limit <n>', '最多返回分组数')
    .option('--json', '输出结构化 JSON')
    .action(
      async (opts: {
        by: UsageGroupBy;
        since?: string;
        until?: string;
        tz?: string;
        channel?: string;
        runtime?: string;
        model?: string;
        device?: string;
        project?: string;
        subagents?: boolean;
        limit?: string;
        json?: boolean;
      }) => {
        const res = await client().summary({
          groupBy: opts.by,
          ...resolveRangeOrSince(opts.since),
          ...(opts.until && { until: opts.until }),
          ...(opts.tz && { tz: opts.tz }),
          ...(opts.channel && { channel: opts.channel }),
          ...(opts.runtime && { runtime: opts.runtime }),
          ...(opts.model && { model: opts.model }),
          ...(opts.device && { device: opts.device }),
          ...(opts.project && { project: opts.project }),
          ...(opts.subagents === false && { includeSubagents: false }),
          ...(opts.limit && { limit: Number(opts.limit) }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatSummaryText(res));
      },
    );

  usageCmd
    .command('session <sessionId>')
    .description('查看单会话（含可选子 Agent）的分通道与分模型 Token 明细')
    .option('--no-subagents', '排除子 Agent 用量')
    .option('--limit <n>', '返回最近调用条数')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        sessionId: string,
        opts: { subagents?: boolean; limit?: string; json?: boolean },
        cmd: Command,
      ) => {
        const res = await client().session(sessionId, {
          ...(opts.subagents === false && { includeSubagents: false }),
          ...(opts.limit && { limit: Number(opts.limit) }),
        });
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else process.stdout.write(formatSessionText(res));
      },
    );

  usageCmd
    .command('export')
    .description('导出脱敏后的 Token 用量汇总或调用明细（CSV / JSON）')
    .addOption(
      new Option('--format <format>', '导出格式').choices([...usageExportFormats]).default('json'),
    )
    .addOption(
      new Option('--view <view>', '导出粒度').choices(['summary', 'calls']).default('summary'),
    )
    .addOption(
      new Option('--by <dimension>', '汇总分组维度')
        .choices([...usageGroupByValues])
        .default('channel'),
    )
    .option('--since <window>', '时间窗预设或起始时间')
    .option('--until <iso>', '结束时间')
    .option('--tz <iana>', '时区')
    .option('--channel <id>', '按通道筛选')
    .option('--runtime <id>', '按运行时筛选')
    .option('--model <name>', '按模型筛选')
    .option('--device <id>', '按设备筛选')
    .option('--project <key>', '按项目筛选')
    .option('--no-subagents', '排除子 Agent')
    .action(
      async (opts: {
        format: UsageExportFormat;
        view: 'summary' | 'calls';
        by: UsageGroupBy;
        since?: string;
        until?: string;
        tz?: string;
        channel?: string;
        runtime?: string;
        model?: string;
        device?: string;
        project?: string;
        subagents?: boolean;
      }) => {
        const payload = await client().exportJson({
          view: opts.view,
          groupBy: opts.by,
          ...resolveRangeOrSince(opts.since),
          ...(opts.until && { until: opts.until }),
          ...(opts.tz && { tz: opts.tz }),
          ...(opts.channel && { channel: opts.channel }),
          ...(opts.runtime && { runtime: opts.runtime }),
          ...(opts.model && { model: opts.model }),
          ...(opts.device && { device: opts.device }),
          ...(opts.project && { project: opts.project }),
          ...(opts.subagents === false && { includeSubagents: false }),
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
    .description('触发用量数据增量重扫（加 --full 全量重扫，仅管理员）')
    .option('--full', '重置水位线并全量重扫')
    .action(async (opts: { full?: boolean }) => {
      output(await client().rescan({ full: Boolean(opts.full) }));
    });
}
