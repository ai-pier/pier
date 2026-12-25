import type { FastifyInstance } from 'fastify';
import {
  PierError,
  type SessionDailyActivityItem,
  type SessionDailyActivityResponse,
} from '@ai-pier/core';
import type { CompletedTurnEvent } from '../storage/event-types.ts';
import type { ServerContext } from '../server.ts';

const DEFAULT_ACTIVITY_DAYS = 14;
const MIN_ACTIVITY_DAYS = 1;
const MAX_ACTIVITY_DAYS = 90;
const MIN_TZ_OFFSET_MINUTES = -840;
const MAX_TZ_OFFSET_MINUTES = 840;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const SIGNED_INT_RE = /^-?\d+$/;

function parseBoundedIntQuery(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
  paramName: string,
): number {
  if (raw === undefined || raw === '') return defaultValue;
  const trimmed = raw.trim();
  if (!SIGNED_INT_RE.test(trimmed)) {
    throw new PierError(
      'invalid_request',
      `${paramName} 必须为 ${min} 到 ${max} 之间的整数。`,
      400,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new PierError(
      'invalid_request',
      `${paramName} 必须为 ${min} 到 ${max} 之间的整数。`,
      400,
    );
  }
  return value;
}

function formatShiftedDateKey(utcMs: number, tzOffsetMinutes: number): string {
  return new Date(utcMs + tzOffsetMinutes * MS_PER_MINUTE).toISOString().slice(0, 10);
}

/**
 * Compute the UTC query lower bound and ordered local calendar day keys for a
 * trailing `days` window under `tzOffsetMinutes` (signed minutes from UTC, e.g. `+480` = UTC+8).
 */
export function buildDailyActivityWindow(
  days: number,
  tzOffsetMinutes: number,
  nowMs: number = Date.now(),
): { querySinceIso: string; dayKeys: string[] } {
  const shiftedNow = new Date(nowMs + tzOffsetMinutes * MS_PER_MINUTE);
  const todayShiftedStartMs = Date.UTC(
    shiftedNow.getUTCFullYear(),
    shiftedNow.getUTCMonth(),
    shiftedNow.getUTCDate(),
  );
  const firstDayShiftedStartMs = todayShiftedStartMs - (days - 1) * MS_PER_DAY;
  const dayKeys: string[] = [];
  for (let i = 0; i < days; i += 1) {
    dayKeys.push(new Date(firstDayShiftedStartMs + i * MS_PER_DAY).toISOString().slice(0, 10));
  }
  // Subtract a 1-day safety margin in the SQL `at >= ?` lower bound so non-Z ISO offsets
  // (if ever present) are still fetched and precisely bucketed in memory by `Date.parse`.
  const firstDayUtcMs = firstDayShiftedStartMs - tzOffsetMinutes * MS_PER_MINUTE;
  const querySinceIso = new Date(firstDayUtcMs - MS_PER_DAY).toISOString();
  return { querySinceIso, dayKeys };
}

/**
 * Pure aggregator for daily completed-turn statistics filtered to `visibleSessionIds`.
 */
export function aggregateDailyActivity(
  rows: readonly CompletedTurnEvent[],
  visibleSessionIds: ReadonlySet<string>,
  days: number,
  tzOffsetMinutes: number,
  nowMs: number = Date.now(),
): SessionDailyActivityResponse {
  const { dayKeys } = buildDailyActivityWindow(days, tzOffsetMinutes, nowMs);
  const buckets = new Map<string, { completedTurns: number; sessions: Set<string> }>();
  for (const key of dayKeys) {
    buckets.set(key, { completedTurns: 0, sessions: new Set<string>() });
  }

  for (const row of rows) {
    if (!row.session || !visibleSessionIds.has(row.session)) continue;
    const ts = Date.parse(row.at);
    if (!Number.isFinite(ts)) continue;
    const key = formatShiftedDateKey(ts, tzOffsetMinutes);
    const bucket = buckets.get(key);
    if (!bucket) continue;
    bucket.completedTurns += 1;
    bucket.sessions.add(row.session);
  }

  let totalCompletedTurns = 0;
  let activeDays = 0;
  const items: SessionDailyActivityItem[] = dayKeys.map((date) => {
    const bucket = buckets.get(date)!;
    totalCompletedTurns += bucket.completedTurns;
    if (bucket.completedTurns > 0) activeDays += 1;
    return {
      date,
      completedTurns: bucket.completedTurns,
      activeSessions: bucket.sessions.size,
    };
  });

  return {
    days,
    tzOffsetMinutes,
    totalCompletedTurns,
    activeDays,
    items,
  };
}

export function registerSessionActivityDailyRoutes(
  api: FastifyInstance,
  { shareGrants, principals, directory, filterCatalogForPrincipal, events }: ServerContext,
) {
  api.get<{ Querystring: { days?: string; tzOffsetMinutes?: string } }>(
    '/sessions/activity-daily',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            days: { type: 'string', maxLength: 16 },
            tzOffsetMinutes: { type: 'string', maxLength: 16 },
          },
        },
      },
    },
    async (req): Promise<SessionDailyActivityResponse> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '外部分享凭证无权访问会话活动统计。', 403);
      }
      const days = parseBoundedIntQuery(
        req.query.days,
        DEFAULT_ACTIVITY_DAYS,
        MIN_ACTIVITY_DAYS,
        MAX_ACTIVITY_DAYS,
        'days',
      );
      const tzOffsetMinutes = parseBoundedIntQuery(
        req.query.tzOffsetMinutes,
        0,
        MIN_TZ_OFFSET_MINUTES,
        MAX_TZ_OFFSET_MINUTES,
        'tzOffsetMinutes',
      );

      const nowMs = Date.now();
      const { querySinceIso } = buildDailyActivityWindow(days, tzOffsetMinutes, nowMs);
      const principal = principals.get(req);
      const [rawCatalog, rows] = await Promise.all([
        directory.read(),
        events.completedTurnsSince
          ? events.completedTurnsSince(querySinceIso)
          : Promise.resolve([]),
      ]);
      const visibleCatalog = principal
        ? await filterCatalogForPrincipal(rawCatalog, principal)
        : rawCatalog;
      const visibleSessionIds = new Set(visibleCatalog.sessions.map((s) => s.id));

      return aggregateDailyActivity(rows, visibleSessionIds, days, tzOffsetMinutes, nowMs);
    },
  );
}
