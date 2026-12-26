import { formatChannelLabel } from './attribution.ts';
import {
  buildMetrics,
  nonNegativeInt,
  usageLimits,
  type UsageChannelKind,
  type UsageFilterParams,
  type UsageHeatmapDay,
  type UsageSplitBy,
  type UsageTimeseriesBucket,
  type UsageTimeseriesQuery,
  type UsageTimeseriesResponse,
} from './model.ts';
import type { UsageObservabilityChannelAggregateRow } from './observability-model.ts';
import {
  computeHeatmapLevels,
  DAY_MS,
  floorDay,
  floorHour,
  formatLocalDay,
  formatLocalHour,
  HOUR_MS,
  parseIntNum,
  resolveTimeRange,
  startOfLocalDayMs,
  type NumericLike,
} from './store-helpers.ts';
import { buildPgCallsWhere, buildPgRollupsWhere } from './store-postgres-schema.ts';
import type { PgUsageReadContext } from './store-postgres-summary.ts';
import type { QueryScopeOptions } from './store-types.ts';

type SeriesAggRow = {
  bms: NumericLike;
  skey?: string;
  input_tokens: NumericLike;
  output_tokens: NumericLike;
  cache_read_tokens: NumericLike;
  cache_write_tokens: NumericLike;
  cache_write_1h_tokens: NumericLike;
  cache_write_1h_known: NumericLike;
  reasoning_tokens: NumericLike;
  reasoning_known: NumericLike;
  call_count: NumericLike;
  total_tokens: NumericLike;
  exact_tokens: NumericLike;
};

interface BucketAccum {
  bucket: string;
  tsMs: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  cacheWrite1hKnown: number;
  reasoning: number;
  reasoningKnown: number;
  calls: number;
  exactTokens: number;
  splits: Map<string, number>;
}

export async function queryPgTimeseries(
  ctx: PgUsageReadContext,
  query: UsageTimeseriesQuery,
  opts: QueryScopeOptions = {},
): Promise<UsageTimeseriesResponse> {
  const nowMs = opts.nowMs ?? Date.now();
  const { sinceMs, untilMs, tz, preset } = resolveTimeRange(query, nowMs);
  const spanMs = Math.max(0, untilMs - sinceMs);
  const granularity: 'hour' | 'day' =
    query.granularity === 'hour' || query.granularity === 'day'
      ? query.granularity
      : spanMs <= 48 * HOUR_MS
        ? 'hour'
        : 'day';
  const splitBy: UsageSplitBy = query.splitBy ?? 'none';
  const useRollups = opts.visibleSessionIds === undefined && !query.sessionId;
  const splitCol =
    splitBy === 'channel'
      ? 'channel_id'
      : splitBy === 'runtime'
        ? 'runtime'
        : splitBy === 'model'
          ? 'canonical_model'
          : splitBy === 'device'
            ? 'device_id'
            : null;

  const bucketMap = new Map<string, BucketAccum>();
  const seriesTotals = new Map<string, number>();

  const addRow = (row: SeriesAggRow, dayTz: string) => {
    const bms = parseIntNum(row.bms);
    const key = granularity === 'hour' ? formatLocalHour(bms, tz) : formatLocalDay(bms, dayTz);
    let acc = bucketMap.get(key);
    if (!acc) {
      acc = {
        bucket: key,
        tsMs: bms,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        cacheWrite1hKnown: 0,
        reasoning: 0,
        reasoningKnown: 0,
        calls: 0,
        exactTokens: 0,
        splits: new Map(),
      };
      bucketMap.set(key, acc);
    }
    acc.input += parseIntNum(row.input_tokens);
    acc.output += parseIntNum(row.output_tokens);
    acc.cacheRead += parseIntNum(row.cache_read_tokens);
    acc.cacheWrite += parseIntNum(row.cache_write_tokens);
    acc.cacheWrite1h += parseIntNum(row.cache_write_1h_tokens);
    acc.cacheWrite1hKnown += parseIntNum(row.cache_write_1h_known);
    acc.reasoning += parseIntNum(row.reasoning_tokens);
    acc.reasoningKnown += parseIntNum(row.reasoning_known);
    acc.calls += parseIntNum(row.call_count);
    acc.exactTokens += parseIntNum(row.exact_tokens);
    if (splitCol && row.skey) {
      const tt = parseIntNum(row.total_tokens);
      acc.splits.set(row.skey, (acc.splits.get(row.skey) ?? 0) + tt);
      seriesTotals.set(row.skey, (seriesTotals.get(row.skey) ?? 0) + tt);
    }
  };

  if (useRollups) {
    const rollupGranularity: 'hour' | 'day' =
      granularity === 'hour' ||
      (tz !== 'UTC' &&
        spanMs <= 30 * DAY_MS &&
        sinceMs >= nowMs - usageLimits.defaultHourRollupDays * DAY_MS)
        ? 'hour'
        : 'day';
    const where = buildPgRollupsWhere(rollupGranularity, query, sinceMs, untilMs);
    const selectSplit = splitCol ? `${splitCol} AS skey,` : '';
    const groupBySql = splitCol ? `GROUP BY bucket_ms, ${splitCol}` : 'GROUP BY bucket_ms';
    const res = await ctx.db.query<SeriesAggRow>(
      `SELECT
         bucket_ms AS bms,
         ${selectSplit}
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
       ${groupBySql}
       ORDER BY bucket_ms ASC`,
      where.params,
    );
    // Day rollups store UTC calendar-day midnights; never apply a negative local offset to them.
    const dayTz = rollupGranularity === 'day' ? 'UTC' : tz;
    for (const row of res.rows) addRow(row, dayTz);
  } else {
    const where = buildPgCallsWhere(query, sinceMs, untilMs, opts.visibleSessionIds);
    if (!where.empty) {
      // Preserve sub-day fidelity for non-UTC local-day grouping (including half/quarter-hour offsets).
      const bucketMsUnit = granularity === 'hour' ? HOUR_MS : tz !== 'UTC' ? 900_000 : DAY_MS;
      const bucketExpr = `((ts_ms / ${bucketMsUnit}) * ${bucketMsUnit})`;
      const selectSplit = splitCol ? `${splitCol} AS skey,` : '';
      const groupBySql = splitCol
        ? `GROUP BY ${bucketExpr}, ${splitCol}`
        : `GROUP BY ${bucketExpr}`;
      const res = await ctx.db.query<SeriesAggRow>(
        `SELECT
           ${bucketExpr} AS bms,
           ${selectSplit}
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
           COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
           COUNT(cache_write_1h_tokens) AS cache_write_1h_known,
           COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
           COUNT(reasoning_tokens) AS reasoning_known,
           COUNT(*) AS call_count,
           COALESCE(SUM(total_tokens), 0) AS total_tokens,
           COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
         FROM ${ctx.tables.calls}
         WHERE ${where.sql}
         ${groupBySql}
         ORDER BY bms ASC`,
        where.params,
      );
      for (const row of res.rows) addRow(row, tz);
    }
  }

  const sortedSeries = [...seriesTotals.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const topKeys = new Set(sortedSeries.slice(0, 6).map(([k]) => k));
  const seriesKeys = sortedSeries.slice(0, 6).map(([key]) => ({
    key,
    label:
      splitBy === 'channel'
        ? formatChannelLabel(key, opts.providersById)
        : splitBy === 'device'
          ? (opts.devicesById?.get(key)?.name ?? (key === 'local' ? 'Local' : key))
          : key,
  }));
  if (sortedSeries.length > 6) seriesKeys.push({ key: '__other__', label: 'Other' });

  const buckets: UsageTimeseriesBucket[] = [...bucketMap.values()]
    .sort((a, b) => a.tsMs - b.tsMs || a.bucket.localeCompare(b.bucket))
    .map((acc) => {
      let splits: Record<string, number> | undefined;
      if (splitCol) {
        splits = {};
        let otherSum = 0;
        for (const [k, v] of acc.splits.entries()) {
          if (topKeys.has(k)) splits[k] = v;
          else otherSum += v;
        }
        if (otherSum > 0) splits['__other__'] = otherSum;
      }
      return {
        bucket: acc.bucket,
        tsMs: acc.tsMs,
        totals: buildMetrics({
          inputTokens: acc.input,
          outputTokens: acc.output,
          cacheReadTokens: acc.cacheRead,
          cacheWriteTokens: acc.cacheWrite,
          cacheWrite1hTokens: acc.cacheWrite1hKnown > 0 ? acc.cacheWrite1h : null,
          reasoningTokens: acc.reasoningKnown > 0 ? acc.reasoning : null,
          callCount: acc.calls,
          sessionCount: 0,
          exactTokens: acc.exactTokens,
        }),
        ...(splits && { splits }),
      };
    });

  const heatmap =
    query.includeHeatmap !== false
      ? await queryHeatmap(ctx, query, tz, nowMs, opts.visibleSessionIds)
      : undefined;

  return {
    range: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      tz,
      ...(preset && { preset }),
    },
    granularity,
    splitBy,
    tz,
    seriesKeys,
    buckets,
    ...(heatmap && { heatmap }),
    ...(opts.devices && { devices: opts.devices }),
  };
}

async function queryHeatmap(
  ctx: PgUsageReadContext,
  filter: UsageFilterParams,
  tz: string,
  nowMs: number,
  visibleSessionIds?: readonly string[],
): Promise<UsageHeatmapDay[]> {
  const totalDays = 371;
  const todayStart = startOfLocalDayMs(nowMs, tz);
  const startMs = todayStart - (totalDays - 1) * DAY_MS;
  const byDate = new Map<string, { totalTokens: number; callCount: number }>();

  if (visibleSessionIds === undefined && !filter.sessionId) {
    const where = buildPgRollupsWhere('day', filter, startMs, nowMs);
    const res = await ctx.db.query<{
      bms: NumericLike;
      total_tokens: NumericLike;
      call_count: NumericLike;
    }>(
      `SELECT bucket_ms AS bms, COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(call_count), 0) AS call_count
       FROM ${ctx.tables.rollups}
       WHERE ${where.sql}
       GROUP BY bucket_ms`,
      where.params,
    );
    for (const row of res.rows) {
      const date = formatLocalDay(parseIntNum(row.bms), tz);
      const cur = byDate.get(date) ?? { totalTokens: 0, callCount: 0 };
      cur.totalTokens += parseIntNum(row.total_tokens);
      cur.callCount += parseIntNum(row.call_count);
      byDate.set(date, cur);
    }
  } else {
    const where = buildPgCallsWhere(filter, startMs, nowMs, visibleSessionIds);
    if (!where.empty) {
      const bucketExpr = `((ts_ms / ${DAY_MS}) * ${DAY_MS})`;
      const res = await ctx.db.query<{
        bms: NumericLike;
        total_tokens: NumericLike;
        call_count: NumericLike;
      }>(
        `SELECT ${bucketExpr} AS bms,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COUNT(*) AS call_count
         FROM ${ctx.tables.calls}
         WHERE ${where.sql}
         GROUP BY ${bucketExpr}`,
        where.params,
      );
      for (const row of res.rows) {
        const date = formatLocalDay(parseIntNum(row.bms), tz);
        const cur = byDate.get(date) ?? { totalTokens: 0, callCount: 0 };
        cur.totalTokens += parseIntNum(row.total_tokens);
        cur.callCount += parseIntNum(row.call_count);
        byDate.set(date, cur);
      }
    }
  }

  const days: Array<{ date: string; totalTokens: number; callCount: number }> = [];
  for (let i = 0; i < totalDays; i++) {
    const dayTs = startMs + i * DAY_MS + 12 * HOUR_MS;
    const date = formatLocalDay(dayTs, tz);
    const entry = byDate.get(date);
    days.push({
      date,
      totalTokens: entry?.totalTokens ?? 0,
      callCount: entry?.callCount ?? 0,
    });
  }
  return computeHeatmapLevels(days);
}

export async function queryPgObservabilityChannels(
  ctx: PgUsageReadContext,
  filter: UsageFilterParams,
  sinceMs: number,
  untilMs: number,
  opts: QueryScopeOptions & { exclusiveUntil?: boolean } = {},
): Promise<UsageObservabilityChannelAggregateRow[]> {
  const nowMs = opts.nowMs ?? Date.now();
  const useRollups = opts.visibleSessionIds === undefined && !filter.sessionId;
  type PgObsRow = {
    channel_id: string;
    channel_kind: string;
    runtime: string;
    canonical_model: string;
    call_count: NumericLike;
    input_tokens: NumericLike;
    output_tokens: NumericLike;
    cache_read_tokens: NumericLike;
    cache_write_tokens: NumericLike;
    total_tokens: NumericLike;
  };
  let rows: readonly PgObsRow[];
  if (useRollups) {
    const gran: 'hour' | 'day' =
      sinceMs >= nowMs - usageLimits.defaultHourRollupDays * DAY_MS ? 'hour' : 'day';
    const stepMs = gran === 'hour' ? HOUR_MS : DAY_MS;
    const startBucket = gran === 'hour' ? floorHour(sinceMs) : floorDay(sinceMs);
    const endBucket =
      (gran === 'hour' ? floorHour(untilMs) : floorDay(untilMs)) -
      (opts.exclusiveUntil ? stepMs : 0);
    if (endBucket < startBucket) return [];
    const where = buildPgRollupsWhere(gran, filter, startBucket, endBucket);
    const res = await ctx.db.query<PgObsRow>(
      `SELECT channel_id, MAX(channel_kind) AS channel_kind, runtime, canonical_model,
              COALESCE(SUM(call_count), 0) AS call_count,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens
       FROM ${ctx.tables.rollups} WHERE ${where.sql}
       GROUP BY channel_id, runtime, canonical_model`,
      where.params,
    );
    rows = res.rows;
  } else {
    const effectiveUntil = opts.exclusiveUntil ? untilMs - 1 : untilMs;
    if (effectiveUntil < sinceMs) return [];
    const where = buildPgCallsWhere(filter, sinceMs, effectiveUntil, opts.visibleSessionIds);
    if (where.empty) return [];
    const res = await ctx.db.query<PgObsRow>(
      `SELECT channel_id, MAX(channel_kind) AS channel_kind, runtime, canonical_model,
              COUNT(*) AS call_count,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens
       FROM ${ctx.tables.calls} WHERE ${where.sql}
       GROUP BY channel_id, runtime, canonical_model`,
      where.params,
    );
    rows = res.rows;
  }
  return rows.map((r) => ({
    channelId: r.channel_id,
    channelKind: r.channel_kind as UsageChannelKind,
    runtime: r.runtime,
    canonicalModel: r.canonical_model,
    calls: nonNegativeInt(parseIntNum(r.call_count)),
    inputTokens: nonNegativeInt(parseIntNum(r.input_tokens)),
    outputTokens: nonNegativeInt(parseIntNum(r.output_tokens)),
    cacheReadTokens: nonNegativeInt(parseIntNum(r.cache_read_tokens)),
    cacheWriteTokens: nonNegativeInt(parseIntNum(r.cache_write_tokens)),
    totalTokens: nonNegativeInt(parseIntNum(r.total_tokens)),
  }));
}
