import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import {
  buildMetrics,
  emptyMetrics,
  nonNegativeInt,
  usageLimits,
  type UsageFilterParams,
  type UsageGroupBy,
  type UsageSummaryGroup,
  type UsageSummaryQuery,
  type UsageSummaryResponse,
  type UsageTokenMetrics,
} from './model.ts';
import {
  callsGroupColumn,
  channelMetadata,
  DAY_MS,
  deviceGroupMetadata,
  parseIntNum,
  resolveTimeRange,
  rollupGroupColumn,
  startOfLocalDayMs,
  type NumericLike,
} from './store-helpers.ts';
import {
  buildPgCallsWhere,
  buildPgRollupsWhere,
  type UsagePostgresTables,
} from './store-postgres-schema.ts';
import type { QueryScopeOptions } from './store-types.ts';

type TotalAggRow = {
  input_tokens: NumericLike;
  output_tokens: NumericLike;
  cache_read_tokens: NumericLike;
  cache_write_tokens: NumericLike;
  cache_write_1h_tokens: NumericLike;
  cache_write_1h_known: NumericLike;
  reasoning_tokens: NumericLike;
  reasoning_known: NumericLike;
  call_count: NumericLike;
  session_count?: NumericLike;
  exact_tokens: NumericLike;
};

type GroupAggRow = TotalAggRow & {
  gkey: string;
  channel_kind: string;
  wire_api?: string | null;
  endpoint_host?: string | null;
  runtime: string;
  total_tokens: NumericLike;
};

export interface PgUsageReadContext {
  readonly db: PluginPostgresDatabaseContext;
  readonly tables: UsagePostgresTables;
  getMeta(key: string): Promise<string | null>;
}

async function queryCoverage(ctx: PgUsageReadContext, opts: QueryScopeOptions = {}) {
  const visibleSessionIds = opts.visibleSessionIds;
  const lastScanAt = await ctx.getMeta('last_scan_at');
  const devices = opts.devices;
  const deviceSummaryMeta =
    devices !== undefined
      ? {
          devicesTotal: devices.length,
          devicesOnline: devices.filter((d) => d.online).length,
          devicesCachedOffline: devices.filter((d) => !d.online && d.lastSyncedAt !== null).length,
          lastFederatedSyncAt:
            opts.lastFederatedSyncAt ?? (await ctx.getMeta('last_federated_sync_at')),
        }
      : {};

  if (visibleSessionIds !== undefined) {
    if (visibleSessionIds.length === 0) {
      return {
        runtimesScanned: [] as string[],
        filesTracked: 0,
        lastScanAt,
        exactCalls: 0,
        estimatedCalls: 0,
        exactRatio: 1,
        ...deviceSummaryMeta,
      };
    }
    const ids = [...visibleSessionIds];
    const rtRes = await ctx.db.query<{ runtime: string }>(
      `SELECT DISTINCT runtime FROM ${ctx.tables.calls}
       WHERE session_id = ANY($1::text[]) OR parent_session_id = ANY($1::text[])`,
      [ids],
    );
    const accRes = await ctx.db.query<{ exact_calls: NumericLike; estimated_calls: NumericLike }>(
      `SELECT
         SUM(CASE WHEN accuracy = 'exact' THEN 1 ELSE 0 END) AS exact_calls,
         SUM(CASE WHEN accuracy = 'estimated' THEN 1 ELSE 0 END) AS estimated_calls
       FROM ${ctx.tables.calls}
       WHERE session_id = ANY($1::text[]) OR parent_session_id = ANY($1::text[])`,
      [ids],
    );
    const exactCalls = nonNegativeInt(parseIntNum(accRes.rows[0]?.exact_calls));
    const estimatedCalls = nonNegativeInt(parseIntNum(accRes.rows[0]?.estimated_calls));
    const total = exactCalls + estimatedCalls;
    return {
      runtimesScanned: rtRes.rows.map((r) => r.runtime).sort(),
      filesTracked: 0,
      lastScanAt,
      exactCalls,
      estimatedCalls,
      exactRatio: total > 0 ? Number((exactCalls / total).toFixed(4)) : 1,
      ...deviceSummaryMeta,
    };
  }

  const wmRes = await ctx.db.query<{ cnt: NumericLike }>(
    `SELECT COUNT(*) AS cnt FROM ${ctx.tables.watermarks}`,
  );
  const remoteFiles = (devices ?? []).reduce(
    (acc, d) => acc + (!d.local ? nonNegativeInt(d.filesTracked) : 0),
    0,
  );
  const rtRes = await ctx.db.query<{ runtime: string }>(
    `SELECT DISTINCT runtime FROM ${ctx.tables.watermarks}
     UNION
     SELECT DISTINCT runtime FROM ${ctx.tables.rollups} WHERE granularity = 'day'`,
  );
  const runtimeSet = new Set(rtRes.rows.map((r) => r.runtime));
  for (const d of devices ?? []) {
    for (const rt of d.runtimesScanned) runtimeSet.add(rt);
  }
  const accRes = await ctx.db.query<{ exact_calls: NumericLike; estimated_calls: NumericLike }>(
    `SELECT
       SUM(CASE WHEN accuracy = 'exact' THEN call_count ELSE 0 END) AS exact_calls,
       SUM(CASE WHEN accuracy = 'estimated' THEN call_count ELSE 0 END) AS estimated_calls
     FROM ${ctx.tables.rollups} WHERE granularity = 'day'`,
  );
  const exactCalls = nonNegativeInt(parseIntNum(accRes.rows[0]?.exact_calls));
  const estimatedCalls = nonNegativeInt(parseIntNum(accRes.rows[0]?.estimated_calls));
  const total = exactCalls + estimatedCalls;
  return {
    runtimesScanned: [...runtimeSet].sort(),
    filesTracked: nonNegativeInt(parseIntNum(wmRes.rows[0]?.cnt)) + remoteFiles,
    lastScanAt,
    exactCalls,
    estimatedCalls,
    exactRatio: total > 0 ? Number((exactCalls / total).toFixed(4)) : 1,
    ...deviceSummaryMeta,
  };
}

async function queryPace(
  ctx: PgUsageReadContext,
  filter: UsageFilterParams,
  tz: string,
  nowMs: number,
  visibleSessionIds?: readonly string[],
) {
  const todayStart = startOfLocalDayMs(nowMs, tz);
  const weekStart = todayStart - 7 * DAY_MS;
  const elapsedFrac = Math.max(0.05, Math.min(1, (nowMs - todayStart) / DAY_MS));

  let todayTokens = 0;
  let todayCalls = 0;
  let prev7dTokens = 0;

  if (visibleSessionIds !== undefined || filter.sessionId) {
    const todayWhere = buildPgCallsWhere(filter, todayStart, nowMs, visibleSessionIds);
    if (!todayWhere.empty) {
      const tRes = await ctx.db.query<{ total: NumericLike; cnt: NumericLike }>(
        `SELECT COALESCE(SUM(total_tokens), 0) AS total, COUNT(*) AS cnt
         FROM ${ctx.tables.calls} WHERE ${todayWhere.sql}`,
        todayWhere.params,
      );
      todayTokens = nonNegativeInt(parseIntNum(tRes.rows[0]?.total));
      todayCalls = nonNegativeInt(parseIntNum(tRes.rows[0]?.cnt));
    }
    const prevWhere = buildPgCallsWhere(filter, weekStart, todayStart - 1, visibleSessionIds);
    if (!prevWhere.empty) {
      const pRes = await ctx.db.query<{ total: NumericLike }>(
        `SELECT COALESCE(SUM(total_tokens), 0) AS total
         FROM ${ctx.tables.calls} WHERE ${prevWhere.sql}`,
        prevWhere.params,
      );
      prev7dTokens = nonNegativeInt(parseIntNum(pRes.rows[0]?.total));
    }
  } else {
    const todayRoll = buildPgRollupsWhere('hour', filter, todayStart, nowMs);
    const tRes = await ctx.db.query<{ total: NumericLike; cnt: NumericLike }>(
      `SELECT COALESCE(SUM(total_tokens), 0) AS total, COALESCE(SUM(call_count), 0) AS cnt
       FROM ${ctx.tables.rollups} WHERE ${todayRoll.sql}`,
      todayRoll.params,
    );
    todayTokens = nonNegativeInt(parseIntNum(tRes.rows[0]?.total));
    todayCalls = nonNegativeInt(parseIntNum(tRes.rows[0]?.cnt));

    const prevRoll = buildPgRollupsWhere('day', filter, weekStart, todayStart - 1);
    const pRes = await ctx.db.query<{ total: NumericLike }>(
      `SELECT COALESCE(SUM(total_tokens), 0) AS total
       FROM ${ctx.tables.rollups} WHERE ${prevRoll.sql}`,
      prevRoll.params,
    );
    prev7dTokens = nonNegativeInt(parseIntNum(pRes.rows[0]?.total));
  }

  const avgDailyTokens = Math.round(prev7dTokens / 7);
  const projectedTodayTokens = Math.round(todayTokens / elapsedFrac);
  const paceRatio =
    avgDailyTokens > 0
      ? Number((todayTokens / avgDailyTokens).toFixed(2))
      : todayTokens > 0
        ? 1
        : 0;
  return { todayTokens, todayCalls, avgDailyTokens, paceRatio, projectedTodayTokens };
}

function buildMetricsFromAgg(row: TotalAggRow | undefined, sessionCountOverride?: number) {
  const cw1hKnown = parseIntNum(row?.cache_write_1h_known);
  const reasoningKnown = parseIntNum(row?.reasoning_known);
  return buildMetrics({
    inputTokens: parseIntNum(row?.input_tokens),
    outputTokens: parseIntNum(row?.output_tokens),
    cacheReadTokens: parseIntNum(row?.cache_read_tokens),
    cacheWriteTokens: parseIntNum(row?.cache_write_tokens),
    cacheWrite1hTokens: cw1hKnown > 0 ? parseIntNum(row?.cache_write_1h_tokens) : null,
    reasoningTokens: reasoningKnown > 0 ? parseIntNum(row?.reasoning_tokens) : null,
    callCount: parseIntNum(row?.call_count),
    sessionCount: sessionCountOverride ?? parseIntNum(row?.session_count),
    exactTokens: parseIntNum(row?.exact_tokens),
  });
}

function formatSummaryGroup(
  row: GroupAggRow,
  groupBy: UsageGroupBy,
  grandTotalTokens: number,
  opts: QueryScopeOptions,
  fromRollups: boolean,
): UsageSummaryGroup {
  const metrics = buildMetricsFromAgg(row, fromRollups ? 0 : undefined);
  const meta =
    groupBy === 'channel' ? channelMetadata(row.gkey, opts.providersById) : { label: row.gkey };
  const devMeta =
    groupBy === 'device' ? deviceGroupMetadata(row.gkey, opts.devicesById) : undefined;
  const wireApi = meta.wireApi ?? row.wire_api ?? undefined;
  const endpointHost = meta.endpointHost ?? row.endpoint_host ?? undefined;
  return {
    key: row.gkey,
    label: devMeta ? devMeta.label : meta.label,
    ...(groupBy === 'channel' && { kind: row.channel_kind }),
    ...(wireApi && { wireApi }),
    ...(endpointHost && { endpointHost }),
    ...((groupBy === 'model' || (!fromRollups && groupBy === 'session')) && {
      runtime: row.runtime,
    }),
    ...(devMeta && {
      ...(devMeta.online !== undefined && { online: devMeta.online }),
      ...(devMeta.local !== undefined && { local: devMeta.local }),
      ...(devMeta.syncStatus && { syncStatus: devMeta.syncStatus }),
      ...(devMeta.lastSyncedAt !== undefined && { lastSyncedAt: devMeta.lastSyncedAt }),
      ...(devMeta.lastSeenAt !== undefined && { lastSeenAt: devMeta.lastSeenAt }),
      ...(devMeta.syncError && { syncError: devMeta.syncError }),
    }),
    metrics,
    share: grandTotalTokens > 0 ? Number((metrics.totalTokens / grandTotalTokens).toFixed(4)) : 0,
  };
}

export async function queryPgSummary(
  ctx: PgUsageReadContext,
  query: UsageSummaryQuery,
  opts: QueryScopeOptions = {},
): Promise<UsageSummaryResponse> {
  const nowMs = opts.nowMs ?? Date.now();
  const { sinceMs, untilMs, tz, preset } = resolveTimeRange(query, nowMs);
  const groupBy: UsageGroupBy = query.groupBy ?? 'channel';
  const limit = Math.max(1, Math.min(usageLimits.maxLimit, query.limit ?? 50));
  const useRollups =
    opts.visibleSessionIds === undefined && !query.sessionId && groupBy !== 'session';

  let totals: UsageTokenMetrics = emptyMetrics();
  const groups: UsageSummaryGroup[] = [];

  if (useRollups) {
    const spanDays = (untilMs - sinceMs) / DAY_MS;
    const granularity: 'hour' | 'day' =
      spanDays <= 14 && sinceMs >= nowMs - usageLimits.defaultHourRollupDays * DAY_MS
        ? 'hour'
        : 'day';
    const where = buildPgRollupsWhere(granularity, query, sinceMs, untilMs);

    const totalRes = await ctx.db.query<TotalAggRow>(
      `SELECT
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
         COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
         COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
         COALESCE(SUM(cache_write_1h_known_calls), 0) AS cache_write_1h_known,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
         COALESCE(SUM(reasoning_known_calls), 0) AS reasoning_known,
         COALESCE(SUM(call_count), 0) AS call_count,
         COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
       FROM ${ctx.tables.rollups} WHERE ${where.sql}`,
      where.params,
    );
    const sessWhere = buildPgCallsWhere(query, sinceMs, untilMs);
    const sessRes = await ctx.db.query<{ cnt: NumericLike }>(
      `SELECT COUNT(DISTINCT session_id) AS cnt FROM ${ctx.tables.calls} WHERE ${sessWhere.sql}`,
      sessWhere.params,
    );
    totals = buildMetricsFromAgg(totalRes.rows[0], parseIntNum(sessRes.rows[0]?.cnt));

    const col = rollupGroupColumn(groupBy as Exclude<UsageGroupBy, 'session'>);
    const limitIdx = where.params.length + 1;
    const groupRes = await ctx.db.query<GroupAggRow>(
      `SELECT
         ${col} AS gkey,
         MAX(channel_kind) AS channel_kind,
         MAX(runtime) AS runtime,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
         COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
         COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
         COALESCE(SUM(cache_write_1h_known_calls), 0) AS cache_write_1h_known,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
         COALESCE(SUM(reasoning_known_calls), 0) AS reasoning_known,
         COALESCE(SUM(call_count), 0) AS call_count,
         COALESCE(SUM(total_tokens), 0) AS total_tokens,
         COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
       FROM ${ctx.tables.rollups}
       WHERE ${where.sql}
       GROUP BY ${col}
       ORDER BY total_tokens DESC, gkey ASC
       LIMIT $${limitIdx}`,
      [...where.params, limit],
    );
    for (const row of groupRes.rows) {
      groups.push(formatSummaryGroup(row, groupBy, totals.totalTokens, opts, true));
    }
  } else {
    const where = buildPgCallsWhere(query, sinceMs, untilMs, opts.visibleSessionIds);
    if (!where.empty) {
      const totalRes = await ctx.db.query<TotalAggRow>(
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
           COUNT(DISTINCT session_id) AS session_count,
           COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
         FROM ${ctx.tables.calls} WHERE ${where.sql}`,
        where.params,
      );
      totals = buildMetricsFromAgg(totalRes.rows[0]);

      const col = callsGroupColumn(groupBy);
      const limitIdx = where.params.length + 1;
      const groupRes = await ctx.db.query<GroupAggRow>(
        `SELECT
           ${col} AS gkey,
           MAX(channel_kind) AS channel_kind,
           MAX(wire_api) AS wire_api,
           MAX(endpoint_host) AS endpoint_host,
           MAX(runtime) AS runtime,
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
         GROUP BY ${col}
         ORDER BY total_tokens DESC, gkey ASC
         LIMIT $${limitIdx}`,
        [...where.params, limit],
      );
      for (const row of groupRes.rows) {
        groups.push(formatSummaryGroup(row, groupBy, totals.totalTokens, opts, false));
      }
    }
  }

  const pace = await queryPace(ctx, query, tz, nowMs, opts.visibleSessionIds);
  const coverage = await queryCoverage(ctx, opts);
  return {
    range: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      tz,
      ...(preset && { preset }),
    },
    totals,
    pace,
    groupBy,
    groups,
    coverage,
    ...(opts.devices && { devices: opts.devices }),
  };
}
