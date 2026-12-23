import {
  cronDayMatches,
  CronScheduleError,
  parseCronExpression,
  type ParsedCronExpression,
} from './cron-parser.ts';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const DEFAULT_MAX_SEARCH_YEARS = 9;
const DEFAULT_MAX_SEARCH_ITERATIONS = 4096;

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormat(timezone: string): Intl.DateTimeFormat {
  let cached = dateTimeFormatCache.get(timezone);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (dateTimeFormatCache.size > 64) {
      const oldest = dateTimeFormatCache.keys().next().value;
      if (oldest !== undefined) dateTimeFormatCache.delete(oldest);
    }
    dateTimeFormatCache.set(timezone, cached);
  }
  return cached;
}

export function getDefaultTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimezone(tz)) return tz;
  } catch {
    /* fallback to UTC */
  }
  return 'UTC';
}

export function isValidTimezone(timezone: string): boolean {
  const trimmed = timezone.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function validateTimezone(timezone?: string): string {
  if (timezone === undefined || !timezone.trim()) return getDefaultTimezone();
  const trimmed = timezone.trim();
  if (!isValidTimezone(trimmed)) {
    throw new CronScheduleError(
      `Invalid IANA timezone "${trimmed}". Expected values like "UTC", "Asia/Shanghai", or "America/New_York".`,
      'invalid_timezone',
    );
  }
  return trimmed;
}

interface WallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

function getWallClockParts(tsMs: number, timezone: string): WallClockParts {
  if (timezone === 'UTC' || timezone === 'Etc/UTC') {
    const d = new Date(tsMs);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      weekday: d.getUTCDay(),
    };
  }

  const parts = getDateTimeFormat(timezone).formatToParts(new Date(tsMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let weekday = 0;

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0;
  }

  return { year, month, day, hour, minute, weekday };
}

function timezoneOffsetMsAt(tsMs: number, timezone: string): number {
  const local = getWallClockParts(tsMs, timezone);
  const localAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  return localAsUtc - tsMs;
}

/**
 * Convert a target wall-clock date/time in `timezone` to the earliest UTC timestamp >= `minMs`.
 * Handles DST fall-back (ambiguous wall-clock) and DST spring-forward (nonexistent wall-clock).
 */
export function wallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
  minMs: number,
): number {
  const normalized = new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
  const y = normalized.getUTCFullYear();
  const m = normalized.getUTCMonth() + 1;
  const d = normalized.getUTCDate();
  const h = normalized.getUTCHours();
  const min = normalized.getUTCMinutes();
  const utcGuess = normalized.getTime();

  if (timezone === 'UTC' || timezone === 'Etc/UTC') {
    return Math.max(utcGuess, minMs);
  }

  // Probe offsets around the target to capture any DST shift (even +/- 2h transitions).
  const probePoints = [utcGuess - 7_200_000, utcGuess, utcGuess + 7_200_000];
  const candidateOffsets = new Set<number>();
  for (const probe of probePoints) {
    const off1 = timezoneOffsetMsAt(probe, timezone);
    candidateOffsets.add(off1);
    const refined = timezoneOffsetMsAt(utcGuess - off1, timezone);
    candidateOffsets.add(refined);
  }

  const exactMatches: number[] = [];
  for (const offset of candidateOffsets) {
    const candidate = utcGuess - offset;
    const check = getWallClockParts(candidate, timezone);
    if (
      check.year === y &&
      check.month === m &&
      check.day === d &&
      check.hour === h &&
      check.minute === min
    ) {
      exactMatches.push(candidate);
    }
  }

  exactMatches.sort((a, b) => a - b);
  for (const match of exactMatches) {
    if (match >= minMs) return match;
  }

  // Target wall-clock falls in a DST spring-forward gap (nonexistent time) or all matches < minMs.
  const sortedOffsets = [...candidateOffsets].sort((a, b) => a - b);
  const smallestOffset = sortedOffsets[0] ?? 0;
  const postGapCandidate = utcGuess - smallestOffset;
  if (postGapCandidate >= minMs) {
    return Math.floor(postGapCandidate / MINUTE_MS) * MINUTE_MS;
  }
  return minMs;
}

export interface NextCronRunOptions {
  maxIterations?: number;
  maxSearchYears?: number;
}

/**
 * Compute the next UTC epoch timestamp (in ms) strictly after `afterMs` that matches `cron`.
 */
export function nextCronRun(
  cron: string | ParsedCronExpression,
  afterMs: number,
  timezone?: string,
  options?: NextCronRunOptions,
): number {
  const parsed = typeof cron === 'string' ? parseCronExpression(cron) : cron;
  const tz = validateTimezone(timezone);
  const maxYears = options?.maxSearchYears ?? DEFAULT_MAX_SEARCH_YEARS;
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_SEARCH_ITERATIONS;
  const startMs = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const horizonMs = startMs + maxYears * 366 * DAY_MS;

  let cursorMs = startMs;

  for (let iter = 0; iter < maxIterations && cursorMs <= horizonMs; iter++) {
    const local = getWallClockParts(cursorMs, tz);

    if (!parsed.monthSet.has(local.month)) {
      const nextMonth = parsed.months.find((m) => m > local.month);
      const targetYear = nextMonth !== undefined ? local.year : local.year + 1;
      const targetMonth = nextMonth ?? parsed.months[0]!;
      const jumped = wallClockToUtcMs(targetYear, targetMonth, 1, 0, 0, tz, cursorMs + MINUTE_MS);
      cursorMs = Math.max(jumped, cursorMs + MINUTE_MS);
      continue;
    }

    if (!cronDayMatches(parsed, local.day, local.weekday)) {
      const jumped = wallClockToUtcMs(
        local.year,
        local.month,
        local.day + 1,
        0,
        0,
        tz,
        cursorMs + MINUTE_MS,
      );
      cursorMs = Math.max(jumped, cursorMs + MINUTE_MS);
      continue;
    }

    if (!parsed.hourSet.has(local.hour)) {
      const nextHour = parsed.hours.find((h) => h > local.hour);
      if (nextHour !== undefined) {
        const jumped = wallClockToUtcMs(
          local.year,
          local.month,
          local.day,
          nextHour,
          parsed.minutes[0]!,
          tz,
          cursorMs + MINUTE_MS,
        );
        cursorMs = Math.max(jumped, cursorMs + MINUTE_MS);
      } else {
        const jumped = wallClockToUtcMs(
          local.year,
          local.month,
          local.day + 1,
          0,
          0,
          tz,
          cursorMs + MINUTE_MS,
        );
        cursorMs = Math.max(jumped, cursorMs + MINUTE_MS);
      }
      continue;
    }

    if (!parsed.minuteSet.has(local.minute)) {
      const nextMinute = parsed.minutes.find((m) => m > local.minute);
      if (nextMinute !== undefined) {
        cursorMs += (nextMinute - local.minute) * MINUTE_MS;
      } else {
        // Advance to the start of the next real hour (handles DST fall-back & half-hour offsets cleanly).
        cursorMs += (60 - local.minute) * MINUTE_MS;
      }
      continue;
    }

    return cursorMs;
  }

  throw new CronScheduleError(
    `Could not compute next run time for "${parsed.normalized}" in timezone "${tz}" within ${maxYears} years.`,
    'unreachable_cron_schedule',
  );
}
