import { formatChannelLabel } from './attribution.ts';
import { nonNegativeInt } from './model.ts';
import {
  normalizeObservabilityWeeks,
  observabilityQueryToFilter,
  USAGE_OBSERVABILITY_CACHE_DROP_PP_THRESHOLD,
  USAGE_OBSERVABILITY_LOW_CACHE_HIT_THRESHOLD,
  USAGE_OBSERVABILITY_LOW_SAMPLE_WEEK_CALLS,
  USAGE_OBSERVABILITY_MIN_CHANNEL_SAMPLE_CALLS,
  USAGE_OBSERVABILITY_MIN_UNCACHED_SPIKE_TOKENS,
  USAGE_OBSERVABILITY_UNCACHED_SPIKE_RATIO,
  type UsageObservabilityChannelAggregateRow,
  type UsageObservabilityChannelRow,
  type UsageObservabilityComparison,
  type UsageObservabilityFlag,
  type UsageObservabilityQuery,
  type UsageObservabilityResponse,
  type UsageObservabilityStatus,
  type UsageObservabilityWeekBucket,
} from './observability-model.ts';
import {
  DAY_MS,
  floorDay,
  formatDateKey,
  getLocalDateParts,
  safeTimezone,
} from './store-helpers.ts';
import type { QueryScopeOptions, UsageStoreLike } from './store-types.ts';

export interface DailyMetricPoint {
  date: string;
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
}

interface WeekCalendarSpec {
  weekStart: string;
  weekEnd: string;
  isCurrentWeek: boolean;
  startYear: number;
  startMonth: number;
  startDay: number;
}

const roundRate = (num: number, den: number): number | null =>
  den > 0 ? Number((num / den).toFixed(4)) : null;
const roundDeltaPp = (cur: number | null, prev: number | null): number | null =>
  cur !== null && prev !== null ? Number(((cur - prev) * 100).toFixed(1)) : null;
const roundRatio = (cur: number, prev: number): number | null =>
  prev > 0 && cur > 0 ? Number((cur / prev).toFixed(2)) : null;

/** Find UTC epoch ms for 00:00:00 local time on calendar date (year, month, day) in `tz`. */
export function startOfLocalCalendarDateMs(
  year: number,
  month: number,
  day: number,
  tz: string,
): number {
  const guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  if (tz === 'UTC') return guess;
  const asUtc = (p: ReturnType<typeof getLocalDateParts>) =>
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  let adj = guess - (asUtc(getLocalDateParts(guess, tz)) - guess);
  for (let i = 0; i < 2; i++) {
    const v = getLocalDateParts(adj, tz);
    if (v.year === year && v.month === month && v.day === day && v.hour === 0 && v.minute === 0) {
      break;
    }
    adj -= asUtc(v) - guess;
  }
  return adj;
}

function localCalendarOffsetStartMs(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
  tz: string,
): number {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return startOfLocalCalendarDateMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), tz);
}

/** Build ordered Monday-anchored week specs covering `weeksCount` weeks up to `nowMs` in `tz`. */
export function buildWeekCalendarSpecs(
  weeksCount: number,
  tz: string,
  nowMs: number,
): { specs: WeekCalendarSpec[]; weekIndexByDate: Map<string, number>; oldestWeekStartMs: number } {
  const { year, month, day } = getLocalDateParts(nowMs, tz);
  const daysSinceMonday = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
  const mon = new Date(Date.UTC(year, month - 1, day - daysSinceMonday));
  const [monY, monM, monD] = [mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate()];

  const specs: WeekCalendarSpec[] = [];
  const weekIndexByDate = new Map<string, number>();

  for (let i = 0; i < weeksCount; i++) {
    const offset = (weeksCount - 1 - i) * 7;
    const s = new Date(Date.UTC(monY, monM - 1, monD - offset));
    const e = new Date(Date.UTC(monY, monM - 1, monD - offset + 6));
    const [sy, sm, sd] = [s.getUTCFullYear(), s.getUTCMonth() + 1, s.getUTCDate()];
    specs.push({
      weekStart: formatDateKey(sy, sm, sd),
      weekEnd: formatDateKey(e.getUTCFullYear(), e.getUTCMonth() + 1, e.getUTCDate()),
      isCurrentWeek: i === weeksCount - 1,
      startYear: sy,
      startMonth: sm,
      startDay: sd,
    });
    for (let d = 0; d < 7; d++) {
      const c = new Date(Date.UTC(sy, sm - 1, sd + d));
      weekIndexByDate.set(
        formatDateKey(c.getUTCFullYear(), c.getUTCMonth() + 1, c.getUTCDate()),
        i,
      );
    }
  }

  const oldest = specs[0];
  return {
    specs,
    weekIndexByDate,
    oldestWeekStartMs: startOfLocalCalendarDateMs(
      oldest.startYear,
      oldest.startMonth,
      oldest.startDay,
      tz,
    ),
  };
}

export function aggregateDailyPointsToWeeks(
  dailyPoints: readonly DailyMetricPoint[],
  weeksCount: number,
  tz: string,
  nowMs: number,
): UsageObservabilityWeekBucket[] {
  const { specs, weekIndexByDate } = buildWeekCalendarSpecs(weeksCount, tz, nowMs);
  const accum = specs.map(() => ({
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  }));
  for (const pt of dailyPoints) {
    const idx = weekIndexByDate.get(pt.date);
    if (idx === undefined) continue;
    const t = accum[idx];
    t.calls += nonNegativeInt(pt.calls);
    t.inputTokens += nonNegativeInt(pt.inputTokens);
    t.cacheReadTokens += nonNegativeInt(pt.cacheReadTokens);
    t.cacheWriteTokens += nonNegativeInt(pt.cacheWriteTokens);
    t.outputTokens += nonNegativeInt(pt.outputTokens);
    t.totalTokens += nonNegativeInt(pt.totalTokens);
  }
  return specs.map((spec, idx) => {
    const a = accum[idx];
    const totalInput = a.inputTokens + a.cacheReadTokens + a.cacheWriteTokens;
    return {
      weekStart: spec.weekStart,
      weekEnd: spec.weekEnd,
      isCurrentWeek: spec.isCurrentWeek,
      ...a,
      cacheHitRate: roundRate(a.cacheReadTokens, totalInput),
      cacheWriteRate: roundRate(a.cacheWriteTokens, totalInput),
      avgInputPerCall: a.calls > 0 ? Math.round(totalInput / a.calls) : 0,
      avgUncachedInputPerCall: a.calls > 0 ? Math.round(a.inputTokens / a.calls) : 0,
      avgOutputPerCall: a.calls > 0 ? Math.round(a.outputTokens / a.calls) : 0,
    };
  });
}

export function buildWeeklyComparison(
  weeks: readonly UsageObservabilityWeekBucket[],
): UsageObservabilityComparison {
  const current = weeks[weeks.length - 1];
  const currentWeekLowSample = current.calls < USAGE_OBSERVABILITY_LOW_SAMPLE_WEEK_CALLS;
  const useCompleteFallback =
    currentWeekLowSample && weeks.length >= 3 && weeks[weeks.length - 2].calls > 0;
  const compared = useCompleteFallback ? weeks[weeks.length - 2] : current;
  const previous = useCompleteFallback ? weeks[weeks.length - 3] : weeks[weeks.length - 2];
  const suppress =
    compared.calls < USAGE_OBSERVABILITY_LOW_SAMPLE_WEEK_CALLS || previous.calls <= 0;

  return {
    basis: useCompleteFallback ? 'latest_complete_week' : 'current_week',
    currentWeekLowSample,
    currentWeekStart: current.weekStart,
    currentWeekCalls: current.calls,
    comparedWeekStart: compared.weekStart,
    previousWeekStart: previous.weekStart,
    comparedWeekCalls: compared.calls,
    previousWeekCalls: previous.calls,
    comparedCacheHitRate: compared.cacheHitRate,
    comparedAvgUncachedInputPerCall: compared.avgUncachedInputPerCall,
    comparedAvgInputPerCall: compared.avgInputPerCall,
    comparedCacheSavedTokens: compared.cacheReadTokens,
    cacheHitRateDeltaPp: suppress
      ? null
      : roundDeltaPp(compared.cacheHitRate, previous.cacheHitRate),
    avgUncachedInputRatio: suppress
      ? null
      : roundRatio(compared.avgUncachedInputPerCall, previous.avgUncachedInputPerCall),
    avgInputRatio: suppress ? null : roundRatio(compared.avgInputPerCall, previous.avgInputPerCall),
    cacheSavedTokens: current.cacheReadTokens,
  };
}

function classifyChannelRow(
  calls: number,
  prevCalls: number,
  cacheHitRate: number | null,
  deltaPp: number | null,
  avgUncached: number,
  prevAvgUncached: number | null,
): { status: UsageObservabilityStatus; flags: UsageObservabilityFlag[] } {
  const minSample = USAGE_OBSERVABILITY_MIN_CHANNEL_SAMPLE_CALLS;
  if (calls < minSample) return { status: 'insufficient', flags: [] };
  const flags: UsageObservabilityFlag[] = [];
  if (cacheHitRate !== null && cacheHitRate < USAGE_OBSERVABILITY_LOW_CACHE_HIT_THRESHOLD) {
    flags.push('low_cache_hit');
  }
  if (
    prevCalls >= minSample &&
    deltaPp !== null &&
    deltaPp <= USAGE_OBSERVABILITY_CACHE_DROP_PP_THRESHOLD
  ) {
    flags.push('cache_drop');
  }
  if (
    prevCalls >= minSample &&
    prevAvgUncached !== null &&
    prevAvgUncached > 0 &&
    avgUncached >= USAGE_OBSERVABILITY_MIN_UNCACHED_SPIKE_TOKENS &&
    avgUncached >= prevAvgUncached * USAGE_OBSERVABILITY_UNCACHED_SPIKE_RATIO
  ) {
    flags.push('uncached_input_spike');
  }
  return { status: flags.length > 0 ? 'watch' : 'healthy', flags };
}

export function buildChannelBreakdown(
  currentRows: readonly UsageObservabilityChannelAggregateRow[],
  previousRows: readonly UsageObservabilityChannelAggregateRow[],
  opts: Pick<QueryScopeOptions, 'providersById'> = {},
): UsageObservabilityChannelRow[] {
  const rowKey = (r: UsageObservabilityChannelAggregateRow) =>
    `${r.channelId}\u0000${r.runtime}\u0000${r.canonicalModel}`;
  const prevMap = new Map(previousRows.map((r) => [rowKey(r), r]));

  const out: UsageObservabilityChannelRow[] = [];
  for (const curr of currentRows) {
    const calls = nonNegativeInt(curr.calls);
    if (calls <= 0) continue;
    const prev = prevMap.get(rowKey(curr));
    const prevCalls = prev ? nonNegativeInt(prev.calls) : 0;
    const inputTokens = nonNegativeInt(curr.inputTokens);
    const cacheReadTokens = nonNegativeInt(curr.cacheReadTokens);
    const cacheWriteTokens = nonNegativeInt(curr.cacheWriteTokens);
    const outputTokens = nonNegativeInt(curr.outputTokens);
    const totalTokens = nonNegativeInt(curr.totalTokens);
    const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens;

    const cacheHitRate = roundRate(cacheReadTokens, totalInput);
    const avgInputPerCall = Math.round(totalInput / calls);
    const avgUncachedInputPerCall = Math.round(inputTokens / calls);
    const avgOutputPerCall = Math.round(outputTokens / calls);

    const hasPrev = Boolean(prev && prevCalls > 0);
    const pInput = hasPrev ? nonNegativeInt(prev!.inputTokens) : 0;
    const pTotalInput = hasPrev
      ? pInput + nonNegativeInt(prev!.cacheReadTokens) + nonNegativeInt(prev!.cacheWriteTokens)
      : 0;
    const prevCacheHitRate = hasPrev
      ? roundRate(nonNegativeInt(prev!.cacheReadTokens), pTotalInput)
      : null;
    const prevAvgInputPerCall = hasPrev ? Math.round(pTotalInput / prevCalls) : null;
    const prevAvgUncachedInputPerCall = hasPrev ? Math.round(pInput / prevCalls) : null;
    const deltaPp = roundDeltaPp(cacheHitRate, prevCacheHitRate);
    const { status, flags } = classifyChannelRow(
      calls,
      prevCalls,
      cacheHitRate,
      deltaPp,
      avgUncachedInputPerCall,
      prevAvgUncachedInputPerCall,
    );

    out.push({
      channelId: curr.channelId,
      channelLabel: formatChannelLabel(curr.channelId, opts.providersById),
      channelKind: curr.channelKind,
      runtime: curr.runtime,
      model: curr.canonicalModel,
      calls,
      prevCalls,
      cacheHitRate,
      prevCacheHitRate,
      deltaPp,
      avgInputPerCall,
      prevAvgInputPerCall,
      avgUncachedInputPerCall,
      prevAvgUncachedInputPerCall,
      avgOutputPerCall,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens,
      status,
      flags,
    });
  }

  const modelTotals = new Map<string, number>();
  for (const r of out) modelTotals.set(r.model, (modelTotals.get(r.model) ?? 0) + r.totalTokens);
  out.sort(
    (a, b) =>
      (modelTotals.get(b.model) ?? 0) - (modelTotals.get(a.model) ?? 0) ||
      a.model.localeCompare(b.model) ||
      b.totalTokens - a.totalTokens ||
      a.channelLabel.localeCompare(b.channelLabel) ||
      a.runtime.localeCompare(b.runtime) ||
      a.channelId.localeCompare(b.channelId),
  );
  return out;
}

export async function queryUsageObservability(
  store: UsageStoreLike,
  query: UsageObservabilityQuery = {},
  opts: QueryScopeOptions = {},
): Promise<UsageObservabilityResponse> {
  const nowMs = opts.nowMs ?? Date.now();
  const tz = safeTimezone(query.tz);
  const weeksCount = normalizeObservabilityWeeks(query.weeks);
  const filter = observabilityQueryToFilter(query);
  const { oldestWeekStartMs } = buildWeekCalendarSpecs(weeksCount, tz, nowMs);
  const shouldSplitHourlyRecent =
    tz !== 'UTC' && opts.visibleSessionIds === undefined && nowMs - oldestWeekStartMs > 28 * DAY_MS;

  const dailyPoints: DailyMetricPoint[] = [];
  const collectTimeseries = async (sinceMs: number, untilMs: number) => {
    if (sinceMs > untilMs) return;
    const ts = await store.queryTimeseries(
      {
        ...filter,
        since: new Date(sinceMs).toISOString(),
        until: new Date(untilMs).toISOString(),
        tz,
        granularity: 'day',
        splitBy: 'none',
        includeHeatmap: false,
      },
      opts,
    );
    for (const { bucket: date, totals: t } of ts.buckets) {
      dailyPoints.push({ date, calls: t.callCount, ...t });
    }
  };

  const today = getLocalDateParts(nowMs, tz);
  const currentWindowSinceMs = localCalendarOffsetStartMs(
    today.year,
    today.month,
    today.day,
    -6,
    tz,
  );
  const previousWindowSinceMs = localCalendarOffsetStartMs(
    today.year,
    today.month,
    today.day,
    -13,
    tz,
  );
  const queryCh = (sinceMs: number, untilMs: number, exclusiveUntil: boolean) =>
    store.queryObservabilityChannels
      ? Promise.resolve(
          store.queryObservabilityChannels(filter, sinceMs, untilMs, {
            ...opts,
            nowMs,
            exclusiveUntil,
          }),
        )
      : Promise.resolve<UsageObservabilityChannelAggregateRow[]>([]);

  const splitMs = floorDay(nowMs - 21 * DAY_MS);
  const [, currentChannelRows, previousChannelRows] = await Promise.all([
    Promise.all(
      shouldSplitHourlyRecent
        ? [collectTimeseries(oldestWeekStartMs, splitMs - 1), collectTimeseries(splitMs, nowMs)]
        : [collectTimeseries(oldestWeekStartMs, nowMs)],
    ),
    queryCh(currentWindowSinceMs, nowMs, false),
    queryCh(previousWindowSinceMs, currentWindowSinceMs, true),
  ]);

  const weeks = aggregateDailyPointsToWeeks(dailyPoints, weeksCount, tz, nowMs);
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    window: {
      weeks: weeksCount,
      since: iso(oldestWeekStartMs),
      until: iso(nowMs),
      tz,
      channelWindowDays: 7,
      currentWindowSince: iso(currentWindowSinceMs),
      currentWindowUntil: iso(nowMs),
      previousWindowSince: iso(previousWindowSinceMs),
      previousWindowUntil: iso(currentWindowSinceMs),
    },
    weeks,
    comparison: buildWeeklyComparison(weeks),
    channelBreakdown: buildChannelBreakdown(currentChannelRows, previousChannelRows, {
      providersById: opts.providersById,
    }),
    ...(opts.devices && { devices: opts.devices }),
  };
}
