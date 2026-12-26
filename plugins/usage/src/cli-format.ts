import type {
  UsageBreakdownResponse,
  UsageChannelsResponse,
  UsageDevicesResponse,
  UsageSessionResponse,
  UsageSessionsResponse,
  UsageSummaryGroup,
  UsageSummaryResponse,
  UsageTimeseriesResponse,
  UsageTokenMetrics,
} from './model.ts';
import type { UsageObservabilityResponse } from './observability-model.ts';

export function formatCompactTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatPercent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

export function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  const formatRow = (cols: string[]) =>
    cols.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  return [formatRow(headers), sep, ...rows.map(formatRow)].join('\n');
}

export function formatSyncBadge(status?: string): string {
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

function formatTotalsLine(t: UsageTokenMetrics): string {
  return `Total: ${formatCompactTokens(t.totalTokens)}  |  Input: ${formatCompactTokens(t.inputTokens)}  |  Output: ${formatCompactTokens(t.outputTokens)}  |  Cache Read: ${formatCompactTokens(t.cacheReadTokens)} (${formatPercent(t.cacheHitRate)})  |  Calls: ${t.callCount}  |  Exact: ${formatPercent(t.exactRatio)}`;
}

function formatGroupsTable(groupBy: string, groups: readonly UsageSummaryGroup[]): string {
  if (groups.length === 0) {
    return 'No usage records found in this window.';
  }
  const isDeviceGroup = groupBy === 'device';
  return renderTable(
    [
      groupBy.toUpperCase(),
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
    groups.map((g) => [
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
  );
}

export function formatSummaryText(summary: UsageSummaryResponse): string {
  const lines: string[] = [];
  lines.push(
    `AI Pier Usage (${summary.range.preset ?? `${summary.range.since}..${summary.range.until}`} · ${summary.range.tz})`,
  );
  lines.push(formatTotalsLine(summary.totals));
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
  lines.push(formatGroupsTable(summary.groupBy, summary.groups));
  return lines.join('\n') + '\n';
}

export function formatBreakdownText(data: UsageBreakdownResponse): string {
  const lines: string[] = [
    `AI Pier Usage Breakdown by ${data.groupBy} (${data.range.preset ?? `${data.range.since}..${data.range.until}`} · ${data.range.tz})`,
    formatTotalsLine(data.totals),
    '',
    formatGroupsTable(data.groupBy, data.groups),
  ];
  return lines.join('\n') + '\n';
}

export function formatChannelsText(data: UsageChannelsResponse): string {
  const lines: string[] = [`AI Pier Usage Channels (${data.channels.length} channels)`];
  lines.push('');
  if (data.channels.length === 0) {
    lines.push('No usage channels observed.');
  } else {
    lines.push(
      renderTable(
        ['CHANNEL', 'KIND', 'TOKENS(30D)', 'CALLS(30D)', 'HOST', 'LAST_SEEN'],
        data.channels.map((c) => [
          c.label !== c.channelId ? `${c.label} (${c.channelId})` : c.channelId,
          c.channelKind,
          formatCompactTokens(c.totalTokens30d),
          String(c.activeCalls30d),
          c.endpointHost ?? '-',
          c.lastSeenAt ?? '-',
        ]),
      ),
    );
  }
  return lines.join('\n') + '\n';
}

export function formatTimeseriesText(data: UsageTimeseriesResponse): string {
  const lines: string[] = [
    `AI Pier Usage Timeseries (${data.granularity} · ${data.range.preset ?? `${data.range.since}..${data.range.until}`} · ${data.tz})`,
    '',
  ];
  if (data.buckets.length === 0) {
    lines.push('No timeseries buckets found in this window.');
  } else {
    lines.push(
      renderTable(
        ['BUCKET', 'TOTAL', 'INPUT', 'OUTPUT', 'CACHE_R', 'HIT%', 'CALLS'],
        data.buckets.map((b) => [
          b.bucket,
          formatCompactTokens(b.totals.totalTokens),
          formatCompactTokens(b.totals.inputTokens),
          formatCompactTokens(b.totals.outputTokens),
          formatCompactTokens(b.totals.cacheReadTokens),
          formatPercent(b.totals.cacheHitRate),
          String(b.totals.callCount),
        ]),
      ),
    );
  }
  return lines.join('\n') + '\n';
}

export function formatDevicesText(data: UsageDevicesResponse): string {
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

export function formatSessionsText(data: UsageSessionsResponse): string {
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

export function formatSessionText(data: UsageSessionResponse): string {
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

function formatNullablePercent(rate: number | null): string {
  return rate === null ? '-' : `${(rate * 100).toFixed(1)}%`;
}

function formatDeltaPp(deltaPp: number | null): string {
  if (deltaPp === null) return '-';
  return `${deltaPp > 0 ? '+' : ''}${deltaPp.toFixed(1)}pp`;
}

export function formatObservabilityText(data: UsageObservabilityResponse): string {
  const c = data.comparison;
  const lines: string[] = [
    `AI Pier Usage Observability (${data.window.weeks}w · ${data.window.tz})`,
    `Hit Rate: ${formatNullablePercent(c.comparedCacheHitRate)} (${formatDeltaPp(c.cacheHitRateDeltaPp)})  |  Avg Uncached/Call: ${formatCompactTokens(c.comparedAvgUncachedInputPerCall)}${c.avgUncachedInputRatio !== null ? ` (${c.avgUncachedInputRatio}x)` : ''}  |  Avg Input/Call: ${formatCompactTokens(c.comparedAvgInputPerCall)}${c.avgInputRatio !== null ? ` (${c.avgInputRatio}x)` : ''}  |  Cache Saved (this wk): ${formatCompactTokens(c.cacheSavedTokens)}`,
  ];
  if (c.currentWeekLowSample) {
    lines.push(
      `Note: Current week (${c.currentWeekStart}) has ${c.currentWeekCalls} calls (<5); weekly deltas reference ${c.comparedWeekStart} vs ${c.previousWeekStart}.`,
    );
  }
  lines.push('');
  lines.push(
    renderTable(
      ['WEEK', 'CALLS', 'HIT%', 'WRITE%', 'AVG_IN', 'AVG_UNCACHED', 'AVG_OUT', 'SAVED'],
      data.weeks.map((w) => [
        `${w.weekStart}${w.isCurrentWeek ? '*' : ''}`,
        String(w.calls),
        formatNullablePercent(w.cacheHitRate),
        formatNullablePercent(w.cacheWriteRate),
        formatCompactTokens(w.avgInputPerCall),
        formatCompactTokens(w.avgUncachedInputPerCall),
        formatCompactTokens(w.avgOutputPerCall),
        formatCompactTokens(w.cacheReadTokens),
      ]),
    ),
  );
  lines.push('');
  if (data.channelBreakdown.length === 0) {
    lines.push('No channel/model calls observed in the last 7 days.');
  } else {
    lines.push('Channel x Runtime x Model (7d vs prev 7d):');
    lines.push(
      renderTable(
        [
          'MODEL',
          'CHANNEL',
          'RUNTIME',
          'CALLS',
          'HIT%',
          'DELTA',
          'AVG_UNCACHED',
          'AVG_IN',
          'STATUS',
        ],
        data.channelBreakdown.map((r) => [
          r.model,
          r.channelLabel,
          r.runtime,
          String(r.calls),
          formatNullablePercent(r.cacheHitRate),
          formatDeltaPp(r.deltaPp),
          formatCompactTokens(r.avgUncachedInputPerCall),
          formatCompactTokens(r.avgInputPerCall),
          r.flags.length > 0 ? `${r.status} (${r.flags.join(',')})` : r.status,
        ]),
      ),
    );
  }
  return lines.join('\n') + '\n';
}
