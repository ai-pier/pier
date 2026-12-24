import type { ProviderProfile } from '@ai-pier/core';
import {
  buildMetrics,
  emptyMetrics,
  nonNegativeInt,
  usageLimits,
  type UsageAccuracy,
  type UsageChannelInfo,
  type UsageChannelKind,
  type UsageChannelsResponse,
  type UsageDeviceStatus,
  type UsageFilterParams,
  type UsageSessionCallItem,
  type UsageSessionChannelRow,
  type UsageSessionListItem,
  type UsageSessionModelRow,
  type UsageSessionResponse,
  type UsageSessionsQuery,
  type UsageSessionsResponse,
  type UsageTokenMetrics,
} from './model.ts';
import {
  channelMetadata,
  DAY_MS,
  floorDay,
  parseIntNum,
  parseNullableInt,
  resolveTimeRange,
  type NumericLike,
} from './store-helpers.ts';
import type { PgUsageReadContext } from './store-postgres-summary.ts';
import { buildPgCallsWhere, type ExistingCallPgRow } from './store-postgres-schema.ts';
import type { QueryScopeOptions } from './store-types.ts';
import { evaluateSessionHealthFromCalls } from './session-health.ts';
import { inferStorageKindFromSource, type SessionHealthSourceInfo } from './session-health-disk.ts';

function sumPgCallRows(list: readonly ExistingCallPgRow[]): UsageTokenMetrics {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cw1h = 0;
  let cw1hKnown = 0;
  let reasoning = 0;
  let reasoningKnown = 0;
  let exactTokens = 0;
  const sessions = new Set<string>();
  for (const r of list) {
    input += parseIntNum(r.input_tokens);
    output += parseIntNum(r.output_tokens);
    cacheRead += parseIntNum(r.cache_read_tokens);
    cacheWrite += parseIntNum(r.cache_write_tokens);
    const cw1hVal = parseNullableInt(r.cache_write_1h_tokens);
    if (cw1hVal !== null) {
      cw1h += cw1hVal;
      cw1hKnown++;
    }
    const rVal = parseNullableInt(r.reasoning_tokens);
    if (rVal !== null) {
      reasoning += rVal;
      reasoningKnown++;
    }
    if (r.accuracy === 'exact') exactTokens += parseIntNum(r.total_tokens);
    sessions.add(r.session_id);
  }
  return buildMetrics({
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    cacheWrite1hTokens: cw1hKnown > 0 ? cw1h : null,
    reasoningTokens: reasoningKnown > 0 ? reasoning : null,
    callCount: list.length,
    sessionCount: sessions.size,
    exactTokens,
  });
}

function mapCallItem(r: ExistingCallPgRow): UsageSessionCallItem {
  return {
    callKey: r.call_key,
    ts: new Date(parseIntNum(r.ts_ms)).toISOString(),
    runtime: r.runtime,
    deviceId: r.device_id,
    channelId: r.channel_id,
    channelKind: r.channel_kind as UsageChannelKind,
    rawModel: r.raw_model,
    canonicalModel: r.canonical_model,
    sessionId: r.session_id,
    parentSessionId: r.parent_session_id,
    inputTokens: parseIntNum(r.input_tokens),
    outputTokens: parseIntNum(r.output_tokens),
    cacheReadTokens: parseIntNum(r.cache_read_tokens),
    cacheWriteTokens: parseIntNum(r.cache_write_tokens),
    cacheWrite1hTokens: parseNullableInt(r.cache_write_1h_tokens),
    reasoningTokens: parseNullableInt(r.reasoning_tokens),
    totalTokens: parseIntNum(r.total_tokens),
    accuracy: r.accuracy as UsageAccuracy,
  };
}

export async function queryPgSession(
  ctx: PgUsageReadContext,
  sessionId: string,
  opts: {
    includeSubagents?: boolean;
    limit?: number;
    device?: string;
    providersById?: ReadonlyMap<string, ProviderProfile>;
    devicesById?: ReadonlyMap<string, UsageDeviceStatus>;
    devices?: UsageDeviceStatus[];
  } = {},
): Promise<UsageSessionResponse> {
  const includeSubagents = opts.includeSubagents !== false;
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 200));
  const params: unknown[] = [sessionId];
  const clauses: string[] = [
    includeSubagents ? '(session_id = $1 OR parent_session_id = $1)' : 'session_id = $1',
  ];
  if (opts.device) {
    params.push(opts.device);
    clauses.push(`device_id = $${params.length}`);
  }
  const res = await ctx.db.query<ExistingCallPgRow>(
    `SELECT * FROM ${ctx.tables.calls} WHERE ${clauses.join(' AND ')} ORDER BY ts_ms DESC, call_key ASC`,
    params,
  );
  const rows = res.rows;

  const subRows = rows.filter(
    (r) => r.parent_session_id === sessionId && r.session_id !== sessionId,
  );
  const subagentIds = new Set(subRows.map((r) => r.session_id));

  const channelBuckets = new Map<string, ExistingCallPgRow[]>();
  const modelBuckets = new Map<string, ExistingCallPgRow[]>();
  for (const r of rows) {
    const ch = channelBuckets.get(r.channel_id) ?? [];
    ch.push(r);
    channelBuckets.set(r.channel_id, ch);
    const md = modelBuckets.get(r.canonical_model) ?? [];
    md.push(r);
    modelBuckets.set(r.canonical_model, md);
  }

  const byChannel: UsageSessionChannelRow[] = [...channelBuckets.entries()]
    .map(([channelId, list]) => {
      const sample = list[0];
      const meta = channelMetadata(channelId, opts.providersById);
      const wireApi = meta.wireApi ?? sample.wire_api ?? undefined;
      const endpointHost = meta.endpointHost ?? sample.endpoint_host ?? undefined;
      return {
        channelId,
        channelKind: sample.channel_kind as UsageChannelKind,
        label: meta.label,
        ...(wireApi && { wireApi }),
        ...(endpointHost && { endpointHost }),
        metrics: sumPgCallRows(list),
      };
    })
    .sort((a, b) => b.metrics.totalTokens - a.metrics.totalTokens);

  const byModel: UsageSessionModelRow[] = [...modelBuckets.entries()]
    .map(([canonicalModel, list]) => ({
      canonicalModel,
      rawModels: [...new Set(list.map((r) => r.raw_model))].sort(),
      metrics: sumPgCallRows(list),
    }))
    .sort((a, b) => b.metrics.totalTokens - a.metrics.totalTokens);

  const mainRowsAsc = rows
    .filter((r) => r.session_id === sessionId)
    .sort(
      (a, b) => parseIntNum(a.ts_ms) - parseIntNum(b.ts_ms) || a.call_key.localeCompare(b.call_key),
    );
  let latestSourceFile: string | null = null;
  let latestSourceKind: string | null = null;
  for (let i = mainRowsAsc.length - 1; i >= 0; i -= 1) {
    const r = mainRowsAsc[i]!;
    if (!latestSourceKind && r.source_kind) latestSourceKind = r.source_kind;
    if (r.source_file) {
      latestSourceFile = r.source_file;
      latestSourceKind = r.source_kind || latestSourceKind;
      break;
    }
  }
  let watermarkBytes = 0;
  if (latestSourceFile) {
    const wmRes = await ctx.db.query<{ file_size: NumericLike }>(
      `SELECT file_size FROM ${ctx.tables.watermarks} WHERE file_path = $1`,
      [latestSourceFile],
    );
    watermarkBytes = nonNegativeInt(parseIntNum(wmRes.rows[0]?.file_size));
  }
  const health = evaluateSessionHealthFromCalls({
    callsAscending: mainRowsAsc.map((r) => ({
      callKey: r.call_key,
      tsMs: parseIntNum(r.ts_ms),
      runtime: r.runtime,
      rawModel: r.raw_model,
      canonicalModel: r.canonical_model,
      inputTokens: parseIntNum(r.input_tokens),
      cacheReadTokens: parseIntNum(r.cache_read_tokens),
      cacheWriteTokens: parseIntNum(r.cache_write_tokens),
    })),
    disk:
      watermarkBytes > 0
        ? {
            bytes: watermarkBytes,
            storageKind: inferStorageKindFromSource(latestSourceFile, latestSourceKind),
          }
        : undefined,
  });

  const primaryDeviceId = rows[0]?.device_id ?? opts.device;
  const primaryDeviceName = primaryDeviceId
    ? (opts.devicesById?.get(primaryDeviceId)?.name ??
      (primaryDeviceId === 'local' ? 'Local' : undefined))
    : undefined;

  return {
    sessionId,
    ...(primaryDeviceId && { deviceId: primaryDeviceId }),
    ...(primaryDeviceName && { deviceName: primaryDeviceName }),
    totals: sumPgCallRows(rows),
    subagentTotals: sumPgCallRows(subRows),
    subagentCount: subagentIds.size,
    byChannel,
    byModel,
    calls: rows.slice(0, limit).map(mapCallItem),
    ...(health && { health }),
    ...(opts.devices && { devices: opts.devices }),
  };
}

export async function queryPgSessionSourceInfo(
  ctx: PgUsageReadContext,
  sessionId: string,
  opts: { device?: string } = {},
): Promise<SessionHealthSourceInfo | undefined> {
  const params: unknown[] = [sessionId];
  const clauses = ['session_id = $1', 'source_file IS NOT NULL'];
  if (opts.device) {
    params.push(opts.device);
    clauses.push(`device_id = $${params.length}`);
  }
  const res = await ctx.db.query<{ source_file: string | null; source_kind: string }>(
    `SELECT source_file, source_kind
     FROM ${ctx.tables.calls}
     WHERE ${clauses.join(' AND ')}
     ORDER BY ts_ms DESC, call_key ASC
     LIMIT 1`,
    params,
  );
  const row = res.rows[0];
  if (!row) return undefined;
  let watermarkBytes = 0;
  if (row.source_file) {
    const wmRes = await ctx.db.query<{ file_size: NumericLike }>(
      `SELECT file_size FROM ${ctx.tables.watermarks} WHERE file_path = $1`,
      [row.source_file],
    );
    watermarkBytes = nonNegativeInt(parseIntNum(wmRes.rows[0]?.file_size));
  }
  return {
    sourceFile: row.source_file,
    sourceKind: row.source_kind,
    watermarkFileSize: watermarkBytes,
  };
}

export async function queryPgSessions(
  ctx: PgUsageReadContext,
  query: UsageSessionsQuery,
  opts: QueryScopeOptions = {},
): Promise<UsageSessionsResponse> {
  const nowMs = opts.nowMs ?? Date.now();
  const { sinceMs, untilMs, tz, preset } = resolveTimeRange(query, nowMs);
  const limit = Math.max(1, Math.min(usageLimits.maxLimit, query.limit ?? 50));
  const where = buildPgCallsWhere(query, sinceMs, untilMs, opts.visibleSessionIds);

  let totals: UsageTokenMetrics = emptyMetrics();
  const sessions: UsageSessionListItem[] = [];

  if (!where.empty) {
    const totalRes = await ctx.db.query<{
      input_tokens: NumericLike;
      output_tokens: NumericLike;
      cache_read_tokens: NumericLike;
      cache_write_tokens: NumericLike;
      cache_write_1h_tokens: NumericLike;
      cache_write_1h_known: NumericLike;
      reasoning_tokens: NumericLike;
      reasoning_known: NumericLike;
      call_count: NumericLike;
      session_count: NumericLike;
      exact_tokens: NumericLike;
    }>(
      `SELECT
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
         COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
         COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
         COUNT(cache_write_1h_tokens) AS cache_write_1h_known,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
         COUNT(reasoning_tokens) AS reasoning_known,
         COUNT(*) AS call_count,
         COUNT(DISTINCT COALESCE(parent_session_id, session_id)) AS session_count,
         COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
       FROM ${ctx.tables.calls} WHERE ${where.sql}`,
      where.params,
    );
    const t = totalRes.rows[0];
    totals = buildMetrics({
      inputTokens: parseIntNum(t?.input_tokens),
      outputTokens: parseIntNum(t?.output_tokens),
      cacheReadTokens: parseIntNum(t?.cache_read_tokens),
      cacheWriteTokens: parseIntNum(t?.cache_write_tokens),
      cacheWrite1hTokens:
        parseIntNum(t?.cache_write_1h_known) > 0 ? parseIntNum(t?.cache_write_1h_tokens) : null,
      reasoningTokens:
        parseIntNum(t?.reasoning_known) > 0 ? parseIntNum(t?.reasoning_tokens) : null,
      callCount: parseIntNum(t?.call_count),
      sessionCount: parseIntNum(t?.session_count),
      exactTokens: parseIntNum(t?.exact_tokens),
    });

    const limitIdx = where.params.length + 1;
    const rowsRes = await ctx.db.query<{
      root_session_id: string;
      runtime: string;
      device_id: string;
      project_key: string;
      last_ts: NumericLike;
      input_tokens: NumericLike;
      output_tokens: NumericLike;
      cache_read_tokens: NumericLike;
      cache_write_tokens: NumericLike;
      cache_write_1h_tokens: NumericLike;
      cache_write_1h_known: NumericLike;
      reasoning_tokens: NumericLike;
      reasoning_known: NumericLike;
      call_count: NumericLike;
      session_count: NumericLike;
      total_tokens: NumericLike;
      exact_tokens: NumericLike;
    }>(
      `SELECT
         COALESCE(parent_session_id, session_id) AS root_session_id,
         MAX(runtime) AS runtime,
         MAX(device_id) AS device_id,
         MAX(project_key) AS project_key,
         MAX(ts_ms) AS last_ts,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
         COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
         COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
         COUNT(cache_write_1h_tokens) AS cache_write_1h_known,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
         COUNT(reasoning_tokens) AS reasoning_known,
         COUNT(*) AS call_count,
         COUNT(DISTINCT session_id) AS session_count,
         COALESCE(SUM(total_tokens), 0) AS total_tokens,
         COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
       FROM ${ctx.tables.calls}
       WHERE ${where.sql}
       GROUP BY COALESCE(parent_session_id, session_id)
       ORDER BY total_tokens DESC, last_ts DESC
       LIMIT $${limitIdx}`,
      [...where.params, limit],
    );

    for (const r of rowsRes.rows) {
      const metrics = buildMetrics({
        inputTokens: parseIntNum(r.input_tokens),
        outputTokens: parseIntNum(r.output_tokens),
        cacheReadTokens: parseIntNum(r.cache_read_tokens),
        cacheWriteTokens: parseIntNum(r.cache_write_tokens),
        cacheWrite1hTokens:
          parseIntNum(r.cache_write_1h_known) > 0 ? parseIntNum(r.cache_write_1h_tokens) : null,
        reasoningTokens:
          parseIntNum(r.reasoning_known) > 0 ? parseIntNum(r.reasoning_tokens) : null,
        callCount: parseIntNum(r.call_count),
        sessionCount: parseIntNum(r.session_count),
        exactTokens: parseIntNum(r.exact_tokens),
      });
      const deviceName = opts.devicesById?.get(r.device_id)?.name;
      sessions.push({
        sessionId: r.root_session_id,
        runtime: r.runtime,
        deviceId: r.device_id,
        ...(deviceName && { deviceName }),
        projectKey: r.project_key,
        lastActivityAt: new Date(parseIntNum(r.last_ts)).toISOString(),
        metrics,
        share:
          totals.totalTokens > 0
            ? Number((metrics.totalTokens / totals.totalTokens).toFixed(4))
            : 0,
      });
    }
  }

  return {
    range: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      tz,
      ...(preset && { preset }),
    },
    totals,
    sessions,
    ...(opts.devices && { devices: opts.devices }),
  };
}

export async function queryPgChannels(
  ctx: PgUsageReadContext,
  opts: QueryScopeOptions & { device?: string } = {},
): Promise<UsageChannelsResponse> {
  const nowMs = opts.nowMs ?? Date.now();
  const since30d = nowMs - 30 * DAY_MS;
  const providersById = opts.providersById ?? new Map<string, ProviderProfile>();
  const map = new Map<string, UsageChannelInfo>();

  if (opts.visibleSessionIds !== undefined) {
    if (opts.visibleSessionIds.length === 0) return { channels: [] };
    const where = buildPgCallsWhere(
      opts.device ? { device: opts.device } : {},
      since30d,
      nowMs,
      opts.visibleSessionIds,
    );
    const res = await ctx.db.query<{
      channel_id: string;
      channel_kind: string;
      wire_api: string | null;
      endpoint_host: string | null;
      calls: NumericLike;
      total_tokens: NumericLike;
      last_ts: NumericLike;
    }>(
      `SELECT channel_id, MAX(channel_kind) AS channel_kind, MAX(wire_api) AS wire_api,
              MAX(endpoint_host) AS endpoint_host, COUNT(*) AS calls,
              COALESCE(SUM(total_tokens), 0) AS total_tokens, MAX(ts_ms) AS last_ts
       FROM ${ctx.tables.calls}
       WHERE ${where.sql}
       GROUP BY channel_id`,
      where.params,
    );
    for (const row of res.rows) {
      const meta = channelMetadata(row.channel_id, providersById);
      const wireApi = meta.wireApi ?? row.wire_api ?? undefined;
      const endpointHost = meta.endpointHost ?? row.endpoint_host ?? undefined;
      const lastTs = parseNullableInt(row.last_ts);
      map.set(row.channel_id, {
        channelId: row.channel_id,
        channelKind: row.channel_kind as UsageChannelKind,
        label: meta.label,
        ...(wireApi && { wireApi }),
        ...(endpointHost && { endpointHost }),
        activeCalls30d: nonNegativeInt(parseIntNum(row.calls)),
        totalTokens30d: nonNegativeInt(parseIntNum(row.total_tokens)),
        lastSeenAt: lastTs ? new Date(lastTs).toISOString() : null,
      });
    }
    return {
      channels: [...map.values()].sort(
        (a, b) => b.totalTokens30d - a.totalTokens30d || a.channelId.localeCompare(b.channelId),
      ),
    };
  }

  for (const profile of providersById.values()) {
    const channelId = profile.id === 'native' ? 'native' : `provider:${profile.id}`;
    const channelKind: UsageChannelKind =
      profile.id === 'native'
        ? 'direct'
        : profile.source === 'extension'
          ? 'provider_extension'
          : 'provider_custom';
    let endpointHost: string | undefined;
    if (profile.baseUrl) {
      try {
        endpointHost = new URL(profile.baseUrl).host || undefined;
      } catch {
        endpointHost = undefined;
      }
    }
    map.set(channelId, {
      channelId,
      channelKind,
      label: profile.id === 'native' ? 'Native' : profile.label,
      ...(profile.wireApi && { wireApi: profile.wireApi }),
      ...(endpointHost && { endpointHost }),
      source: profile.source,
      activeCalls30d: 0,
      totalTokens30d: 0,
      lastSeenAt: null,
    });
  }

  const deviceClause = opts.device ? ' AND device_id = $2' : '';
  const deviceParams: unknown[] = opts.device
    ? [floorDay(since30d), opts.device]
    : [floorDay(since30d)];
  const res = await ctx.db.query<{
    channel_id: string;
    channel_kind: string;
    calls: NumericLike;
    total_tokens: NumericLike;
    last_bucket: NumericLike;
  }>(
    `SELECT channel_id, MAX(channel_kind) AS channel_kind,
            COALESCE(SUM(call_count), 0) AS calls,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            MAX(bucket_ms) AS last_bucket
     FROM ${ctx.tables.rollups}
     WHERE granularity = 'day' AND bucket_ms >= $1${deviceClause}
     GROUP BY channel_id`,
    deviceParams,
  );
  for (const row of res.rows) {
    const lastBucket = parseNullableInt(row.last_bucket);
    const existing = map.get(row.channel_id);
    if (existing) {
      existing.activeCalls30d = nonNegativeInt(parseIntNum(row.calls));
      existing.totalTokens30d = nonNegativeInt(parseIntNum(row.total_tokens));
      existing.lastSeenAt = lastBucket ? new Date(lastBucket).toISOString() : null;
    } else {
      const meta = channelMetadata(row.channel_id, providersById);
      map.set(row.channel_id, {
        channelId: row.channel_id,
        channelKind: row.channel_kind as UsageChannelKind,
        label: meta.label,
        ...(meta.wireApi && { wireApi: meta.wireApi }),
        ...(meta.endpointHost && { endpointHost: meta.endpointHost }),
        activeCalls30d: nonNegativeInt(parseIntNum(row.calls)),
        totalTokens30d: nonNegativeInt(parseIntNum(row.total_tokens)),
        lastSeenAt: lastBucket ? new Date(lastBucket).toISOString() : null,
      });
    }
  }
  return {
    channels: [...map.values()].sort(
      (a, b) => b.totalTokens30d - a.totalTokens30d || a.channelId.localeCompare(b.channelId),
    ),
  };
}

export async function queryPgCallsForExport(
  ctx: PgUsageReadContext,
  query: UsageFilterParams,
  opts: QueryScopeOptions = {},
  limit: number = usageLimits.maxExportRows,
): Promise<UsageSessionCallItem[]> {
  const nowMs = opts.nowMs ?? Date.now();
  const { sinceMs, untilMs } = resolveTimeRange(query, nowMs);
  const where = buildPgCallsWhere(query, sinceMs, untilMs, opts.visibleSessionIds);
  if (where.empty) return [];
  const safeLimit = Math.max(1, Math.min(usageLimits.maxExportRows, limit));
  const limitIdx = where.params.length + 1;
  const res = await ctx.db.query<ExistingCallPgRow>(
    `SELECT call_key, ts_ms, runtime, device_id, channel_id, channel_kind, raw_model, canonical_model,
            session_id, parent_session_id, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, cache_write_1h_tokens, reasoning_tokens, total_tokens, accuracy
     FROM ${ctx.tables.calls}
     WHERE ${where.sql}
     ORDER BY ts_ms DESC, call_key ASC
     LIMIT $${limitIdx}`,
    [...where.params, safeLimit],
  );
  return res.rows.map(mapCallItem);
}
