import type { UsageSessionCallItem, UsageSummaryResponse } from './model.ts';

export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatCsvRows(
  headers: readonly string[],
  rows: ReadonlyArray<readonly (string | number | null | undefined)[]>,
): string {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

export function formatSummaryCsv(summary: UsageSummaryResponse): string {
  return formatCsvRows(
    [
      'group_by',
      'key',
      'label',
      'kind',
      'wire_api',
      'endpoint_host',
      'input_tokens',
      'output_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'cache_write_1h_tokens',
      'reasoning_tokens',
      'total_tokens',
      'cache_hit_rate',
      'call_count',
      'share',
      'exact_ratio',
    ],
    summary.groups.map((g) => [
      summary.groupBy,
      g.key,
      g.label,
      g.kind ?? '',
      g.wireApi ?? '',
      g.endpointHost ?? '',
      g.metrics.inputTokens,
      g.metrics.outputTokens,
      g.metrics.cacheReadTokens,
      g.metrics.cacheWriteTokens,
      g.metrics.cacheWrite1hTokens,
      g.metrics.reasoningTokens,
      g.metrics.totalTokens,
      g.metrics.cacheHitRate,
      g.metrics.callCount,
      g.share,
      g.metrics.exactRatio,
    ]),
  );
}

export function formatCallsCsv(calls: readonly UsageSessionCallItem[]): string {
  return formatCsvRows(
    [
      'ts',
      'device_id',
      'runtime',
      'channel_id',
      'channel_kind',
      'canonical_model',
      'raw_model',
      'session_id',
      'parent_session_id',
      'input_tokens',
      'output_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'cache_write_1h_tokens',
      'reasoning_tokens',
      'total_tokens',
      'accuracy',
    ],
    calls.map((c) => [
      c.ts,
      c.deviceId ?? '',
      c.runtime,
      c.channelId,
      c.channelKind,
      c.canonicalModel,
      c.rawModel,
      c.sessionId,
      c.parentSessionId ?? '',
      c.inputTokens,
      c.outputTokens,
      c.cacheReadTokens,
      c.cacheWriteTokens,
      c.cacheWrite1hTokens,
      c.reasoningTokens,
      c.totalTokens,
      c.accuracy,
    ]),
  );
}
