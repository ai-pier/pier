import { type Command, Option } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { UsageClient } from './client.ts';
import { registerQuotaCli } from './quota-cli.ts';
import { formatCallsCsv, formatSummaryCsv } from './export-format.ts';
import {
  usageExportFormats,
  usageGroupByValues,
  usageRangePresets,
  type UsageDevicesResponse,
  type UsageExportFormat,
  type UsageGroupBy,
  type UsageRangePreset,
  type UsageSessionCallItem,
  type UsageSessionResponse,
  type UsageSessionsResponse,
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

function formatSyncBadge(status?: string): string {
  switch (status) {
    case 'local':
      return 'local';
    case 'synced':
      return 'online';
    case 'offline_cached':
      return 'offline/cached';
    case 'offline':
      return 'offline';
    case 'unsupported':
      return 'no-plugin';
    case 'error':
      return 'error';
    case 'syncing':
      return 'syncing';
    case 'pending':
      return 'pending';
    default:
      return '';
  }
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
  if (summary.devices && summary.devices.length > 1) {
    const online = summary.devices.filter((d) => d.online).length;
    const cachedOffline = summary.devices.filter(
      (d) => !d.online && d.syncStatus === 'offline_cached',
    ).length;
    const failed = summary.devices.filter((d) => d.syncStatus === 'error').length;
    const bits = [`Devices: ${online}/${summary.devices.length} online`];
    if (cachedOffline > 0) bits.push(`${cachedOffline} offline (cached)`);
    if (failed > 0) bits.push(`${failed} sync error`);
    lines.push(bits.join(' · '));
  }
  lines.push('');
  if (summary.groups.length === 0) {
    lines.push('No usage records found in this window.');
  } else {
    const isDeviceGroup = summary.groupBy === 'device';
    lines.push(
      renderTable(
        [
          summary.groupBy.toUpperCase(),
          ...(isDeviceGroup ? ['STATUS'] : []),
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
          g.label !== g.key ? `${g.label} (${g.key.slice(0, 12)})` : g.key,
          ...(isDeviceGroup
            ? [formatSyncBadge(g.syncStatus) || (g.online ? 'online' : 'offline')]
            : []),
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

function formatDevicesText(data: UsageDevicesResponse): string {
  const lines: string[] = [];
  const online = data.devices.filter((d) => d.online).length;
  lines.push(
    `AI Pier Usage Devices (${online}/${data.devices.length} online${data.lastFederatedSyncAt ? ` · last sync ${data.lastFederatedSyncAt}` : ''})`,
  );
  lines.push('');
  if (data.devices.length === 0) {
    lines.push('No paired devices found.');
  } else {
    lines.push(
      renderTable(
        ['DEVICE', 'ID', 'STATUS', 'TOKENS(30D)', 'CALLS', 'FILES', 'LAST_SYNCED'],
        data.devices.map((d) => [
          d.name,
          d.deviceId.slice(0, 12),
          formatSyncBadge(d.syncStatus),
          formatCompactTokens(d.totalTokens30d ?? 0),
          String(d.callCount30d ?? 0),
          String(d.filesTracked),
          d.lastSyncedAt ?? '-',
        ]),
      ),
    );
  }
  return lines.join('\n') + '\n';
}

function formatSessionsText(data: UsageSessionsResponse): string {
  const lines: string[] = [];
  lines.push(
    `AI Pier Usage Sessions (${data.range.preset ?? `${data.range.since}..${data.range.until}`} · ${data.sessions.length} sessions)`,
  );
  lines.push('');
  if (data.sessions.length === 0) {
    lines.push('No sessions with usage found in this window.');
  } else {
    lines.push(
      renderTable(
        ['SESSION', 'DEVICE', 'RUNTIME', 'TOTAL', 'SHARE', 'HIT%', 'CALLS'],
        data.sessions.map((s) => [
          s.sessionId,
          s.deviceName ?? s.deviceId.slice(0, 12),
          s.runtime,
          formatCompactTokens(s.metrics.totalTokens),
          formatPercent(s.share),
          formatPercent(s.metrics.cacheHitRate),
          String(s.metrics.callCount),
        ]),
      ),
    );
  }
  return lines.join('\n') + '\n';
}

function formatSessionText(data: UsageSessionResponse): string {
  const lines: string[] = [];
  const t = data.totals;
  lines.push(
    `Session: ${data.sessionId}${data.deviceName ? `  (${data.deviceName})` : data.deviceId ? `  (${data.deviceId})` : ''}`,
  );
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

function mergeSubcommandOpts<T extends Record<string, unknown>>(
  opts: T,
  cmd: Command,
): T & { subagents?: boolean; json?: boolean; refresh?: boolean; device?: string } {
  const globals = cmd.optsWithGlobals() as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...globals };
  for (const [k, v] of Object.entries(opts)) {
    if (v !== undefined) merged[k] = v;
  }
  if (opts.subagents === false || globals.subagents === false) {
    merged.subagents = false;
  }
  if (opts.json === true || globals.json === true) {
    merged.json = true;
  }
  if (opts.refresh === true || globals.refresh === true) {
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

  const usageCmd = program
    .command('usage')
    .enablePositionalOptions()
    .description('查看跨设备多通道精确 Token 用量统计与分账报表')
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
    .option('--device <id>', '按设备 ID 筛选（支持 local 表示本机 Hub）')
    .option('--project <key>', '按项目标识筛选')
    .option('--no-subagents', '排除子 Agent 会话用量')
    .option('--limit <n>', '最多返回分组数')
    .option('--refresh', '查询前主动同步在线远端设备增量用量')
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
        refresh?: boolean;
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
          ...(opts.refresh && { refresh: true }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatSummaryText(res));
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

  usageCmd
    .command('sessions')
    .description('按 Token 用量排行查看会话列表（支持 --device 筛选）')
    .option('--since <window>', '时间窗预设（today/7d/30d/90d/365d/all）或起始时间')
    .option('--until <iso>', '结束时间（ISO 8601）')
    .option('--tz <iana>', '时区')
    .option('--channel <id>', '按通道筛选')
    .option('--runtime <id>', '按运行时筛选')
    .option('--model <name>', '按模型筛选')
    .option('--device <id>', '按设备 ID 筛选')
    .option('--project <key>', '按项目标识筛选')
    .option('--no-subagents', '排除子 Agent 会话用量')
    .option('--limit <n>', '最多返回会话数')
    .option('--refresh', '查询前同步在线远端设备')
    .option('--json', '输出结构化 JSON')
    .action(
      async (
        rawOpts: {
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
          refresh?: boolean;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        const opts = mergeSubcommandOpts(rawOpts, cmd);
        const res = await client().sessions({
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
          ...(opts.refresh && { refresh: true }),
        });
        if (opts.json) output(res);
        else process.stdout.write(formatSessionsText(res));
      },
    );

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
          ...(opts.limit && { limit: Number(opts.limit) }),
          ...(opts.refresh && { refresh: true }),
        });
        if (opts.json) output(res);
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
    .option('--refresh', '导出前同步在线远端设备')
    .action(
      async (
        rawOpts: {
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
          refresh?: boolean;
        },
        cmd: Command,
      ) => {
        const opts = mergeSubcommandOpts(rawOpts, cmd);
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
          ...(opts.refresh && { refresh: true }),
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

  registerQuotaCli(ctx);
}
