import type { CronJobKind } from './model.ts';

export class CronScheduleError extends Error {
  readonly code: string;

  constructor(message: string, code = 'invalid_cron_expression') {
    super(message);
    this.name = 'CronScheduleError';
    this.code = code;
  }
}

export interface ParsedCronExpression {
  raw: string;
  normalized: string;
  minutes: readonly number[];
  hours: readonly number[];
  daysOfMonth: readonly number[];
  months: readonly number[];
  daysOfWeek: readonly number[];
  minuteSet: ReadonlySet<number>;
  hourSet: ReadonlySet<number>;
  domSet: ReadonlySet<number>;
  monthSet: ReadonlySet<number>;
  dowSet: ReadonlySet<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  allowSevenAsZero?: boolean;
}

const MINUTE_SPEC: FieldSpec = { name: 'minute', min: 0, max: 59 };
const HOUR_SPEC: FieldSpec = { name: 'hour', min: 0, max: 23 };
const DOM_SPEC: FieldSpec = { name: 'day-of-month', min: 1, max: 31 };
const MONTH_SPEC: FieldSpec = { name: 'month', min: 1, max: 12 };
const DOW_SPEC: FieldSpec = { name: 'day-of-week', min: 0, max: 7, allowSevenAsZero: true };

const MAX_DAYS_IN_LEAP_YEAR = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_SEARCH_YEARS = 9;
const MAX_SEARCH_ITERATIONS = 4096;

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let cached = formatterCache.get(timezone);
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
    if (formatterCache.size > 64) {
      const oldest = formatterCache.keys().next().value;
      if (oldest !== undefined) formatterCache.delete(oldest);
    }
    formatterCache.set(timezone, cached);
  }
  return cached;
}

export function getDefaultTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimezone(tz)) return tz;
  } catch {
    // Fallback to UTC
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

function parseUnsignedInt(raw: string, fieldName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new CronScheduleError(
      `Invalid ${fieldName} token "${raw}": expected an integer.`,
      'invalid_cron_expression',
    );
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new CronScheduleError(
      `Invalid ${fieldName} token "${raw}": number out of safe range.`,
      'invalid_cron_expression',
    );
  }
  return n;
}

function parseField(raw: string, spec: FieldSpec): { values: number[]; wildcard: boolean } {
  if (!raw) {
    throw new CronScheduleError(
      `Empty ${spec.name} field in cron expression.`,
      'invalid_cron_expression',
    );
  }

  const values = new Set<number>();
  const segments = raw.split(',');
  const span = spec.max - spec.min + 1;

  for (const segment of segments) {
    if (!segment) {
      throw new CronScheduleError(
        `Invalid ${spec.name} field "${raw}": empty list entry.`,
        'invalid_cron_expression',
      );
    }

    const slashParts = segment.split('/');
    if (slashParts.length > 2) {
      throw new CronScheduleError(
        `Invalid ${spec.name} segment "${segment}": multiple "/" step separators.`,
        'invalid_cron_expression',
      );
    }

    const rangePart = slashParts[0]!;
    const stepPart = slashParts[1];
    let step = 1;

    if (stepPart !== undefined) {
      step = parseUnsignedInt(stepPart, `${spec.name} step`);
      if (step < 1 || step > span) {
        throw new CronScheduleError(
          `Invalid ${spec.name} step "${stepPart}" in "${segment}": step must be between 1 and ${span}.`,
          'invalid_cron_expression',
        );
      }
    }

    let start: number;
    let end: number;

    if (rangePart === '*') {
      start = spec.min;
      end = spec.allowSevenAsZero ? 6 : spec.max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw new CronScheduleError(
          `Invalid ${spec.name} range "${segment}": expected "start-end".`,
          'invalid_cron_expression',
        );
      }
      start = parseUnsignedInt(bounds[0], spec.name);
      end = parseUnsignedInt(bounds[1], spec.name);
      if (start < spec.min || start > spec.max || end < spec.min || end > spec.max) {
        throw new CronScheduleError(
          `Out-of-range ${spec.name} "${segment}": allowed values are ${spec.min}-${spec.max}.`,
          'invalid_cron_expression',
        );
      }
      if (start > end) {
        throw new CronScheduleError(
          `Invalid ${spec.name} range "${segment}": start (${start}) cannot exceed end (${end}).`,
          'invalid_cron_expression',
        );
      }
    } else {
      if (stepPart !== undefined) {
        throw new CronScheduleError(
          `Invalid ${spec.name} segment "${segment}": use "*/${stepPart}" or "${rangePart}-${spec.max}/${stepPart}" for stepped values.`,
          'invalid_cron_expression',
        );
      }
      const single = parseUnsignedInt(rangePart, spec.name);
      if (single < spec.min || single > spec.max) {
        throw new CronScheduleError(
          `Out-of-range ${spec.name} "${single}": allowed values are ${spec.min}-${spec.max}.`,
          'invalid_cron_expression',
        );
      }
      start = single;
      end = single;
    }

    for (let v = start; v <= end; v += step) {
      values.add(spec.allowSevenAsZero && v === 7 ? 0 : v);
    }
  }

  const sorted = [...values].sort((a, b) => a - b);
  return {
    values: sorted,
    wildcard: raw === '*',
  };
}

export function parseCronExpression(expr: string): ParsedCronExpression {
  if (typeof expr !== 'string') {
    throw new CronScheduleError('Cron expression must be a string.');
  }
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new CronScheduleError('Cron expression cannot be empty.');
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    throw new CronScheduleError(
      `Cron expression must have exactly 5 fields (minute hour dom month dow), got ${parts.length}: "${trimmed}".`,
    );
  }

  const minute = parseField(parts[0]!, MINUTE_SPEC);
  const hour = parseField(parts[1]!, HOUR_SPEC);
  const dom = parseField(parts[2]!, DOM_SPEC);
  const month = parseField(parts[3]!, MONTH_SPEC);
  const dow = parseField(parts[4]!, DOW_SPEC);

  // Detect impossible calendar dates when day-of-month is strictly constrained (and dow is wildcard).
  if (!dom.wildcard && dow.wildcard) {
    let hasReachableDate = false;
    for (const m of month.values) {
      const maxDay = MAX_DAYS_IN_LEAP_YEAR[m] ?? 0;
      if (dom.values.some((d) => d <= maxDay)) {
        hasReachableDate = true;
        break;
      }
    }
    if (!hasReachableDate) {
      throw new CronScheduleError(
        `Cron expression "${trimmed}" cannot match any calendar date (selected day-of-month never occurs in selected month).`,
      );
    }
  }

  return {
    raw: expr,
    normalized: parts.join(' '),
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    minuteSet: new Set(minute.values),
    hourSet: new Set(hour.values),
    domSet: new Set(dom.values),
    monthSet: new Set(month.values),
    dowSet: new Set(dow.values),
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  };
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

  const parts = getFormatter(timezone).formatToParts(new Date(tsMs));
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
function wallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
  minMs: number,
): number {
  // Normalize overflowed day/month via Date.UTC (e.g. day=32 -> next month's day 1)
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
  // Pick the earliest UTC instant after the gap (or minMs if already past).
  const sortedOffsets = [...candidateOffsets].sort((a, b) => a - b);
  const smallestOffset = sortedOffsets[0] ?? 0;
  // Using the pre-gap (smaller) offset places us right after the spring-forward boundary.
  const postGapCandidate = utcGuess - smallestOffset;
  if (postGapCandidate >= minMs) {
    // Align down to the exact minute boundary.
    return Math.floor(postGapCandidate / MINUTE_MS) * MINUTE_MS;
  }
  return minMs;
}

function dayMatches(parsed: ParsedCronExpression, dom: number, dow: number): boolean {
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return parsed.dowSet.has(dow);
  if (parsed.dowWildcard) return parsed.domSet.has(dom);
  // Standard Vixie Cron semantics: when both DOM and DOW are restricted, either matches.
  return parsed.domSet.has(dom) || parsed.dowSet.has(dow);
}

/**
 * Compute the next UTC epoch timestamp (in ms) strictly after `afterMs` that matches `cron`.
 */
export function nextCronRun(
  cron: string | ParsedCronExpression,
  afterMs: number,
  timezone?: string,
): number {
  const parsed = typeof cron === 'string' ? parseCronExpression(cron) : cron;
  const tz = validateTimezone(timezone);
  const startMs = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const horizonMs = startMs + MAX_SEARCH_YEARS * 366 * DAY_MS;

  let cursorMs = startMs;

  for (let iter = 0; iter < MAX_SEARCH_ITERATIONS && cursorMs <= horizonMs; iter++) {
    const local = getWallClockParts(cursorMs, tz);

    // 1. Month check
    if (!parsed.monthSet.has(local.month)) {
      const nextMonth = parsed.months.find((m) => m > local.month);
      const targetYear = nextMonth !== undefined ? local.year : local.year + 1;
      const targetMonth = nextMonth ?? parsed.months[0]!;
      const jumped = wallClockToUtcMs(targetYear, targetMonth, 1, 0, 0, tz, cursorMs + MINUTE_MS);
      cursorMs = Math.max(jumped, cursorMs + MINUTE_MS);
      continue;
    }

    // 2. Day check (DOM / DOW)
    if (!dayMatches(parsed, local.day, local.weekday)) {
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

    // 3. Hour check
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

    // 4. Minute check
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
    `Could not compute next run time for "${parsed.normalized}" in timezone "${tz}" within ${MAX_SEARCH_YEARS} years.`,
    'unreachable_cron_schedule',
  );
}

export function validateRunAt(runAt: string): string {
  if (typeof runAt !== 'string' || !runAt.trim()) {
    throw new CronScheduleError(
      'One-shot job requires a valid ISO 8601 runAt timestamp.',
      'invalid_run_at',
    );
  }
  const trimmed = runAt.trim();
  // Require full ISO 8601 date-time string with date and time components
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    throw new CronScheduleError(
      `Invalid runAt "${trimmed}": expected ISO 8601 timestamp with timezone (e.g. "2026-12-31T09:00:00Z" or "2026-12-31T09:00:00+08:00").`,
      'invalid_run_at',
    );
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new CronScheduleError(`Invalid runAt timestamp "${trimmed}".`, 'invalid_run_at');
  }
  return new Date(ms).toISOString();
}

export function computeNextRunAt(
  schedule: {
    enabled: boolean;
    kind: CronJobKind;
    cron: string | null;
    runAt: string | null;
    timezone: string;
    maxRuns: number | null;
    runCount: number;
  },
  afterMs: number,
): string | null {
  if (!schedule.enabled) return null;
  if (schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns) return null;

  if (schedule.kind === 'once') {
    if (!schedule.runAt) return null;
    const normalized = validateRunAt(schedule.runAt);
    return normalized;
  }

  if (!schedule.cron) return null;
  const nextMs = nextCronRun(schedule.cron, afterMs, schedule.timezone);
  return new Date(nextMs).toISOString();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

const DOW_LABELS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const DOW_LABELS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function describeCron(expr: string, locale: 'zh' | 'en' = 'zh'): string {
  const isEn = locale === 'en';
  let parsed: ParsedCronExpression;
  try {
    parsed = parseCronExpression(expr);
  } catch {
    return expr;
  }

  const parts = parsed.normalized.split(' ');
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = parts;

  if (parsed.normalized === '* * * * *') {
    return isEn ? 'Every minute' : '每分钟';
  }

  const stepMin = /^\*\/(\d+)$/.exec(minRaw!);
  if (stepMin && hourRaw === '*' && domRaw === '*' && monthRaw === '*' && dowRaw === '*') {
    return isEn ? `Every ${stepMin[1]} minutes` : `每 ${stepMin[1]} 分钟`;
  }

  const stepHour = /^\*\/(\d+)$/.exec(hourRaw!);
  if (
    parsed.minutes.length === 1 &&
    stepHour &&
    domRaw === '*' &&
    monthRaw === '*' &&
    dowRaw === '*'
  ) {
    const m = pad2(parsed.minutes[0]!);
    return isEn ? `Every ${stepHour[1]} hours at :${m}` : `每 ${stepHour[1]} 小时 :${m}`;
  }

  if (
    parsed.minutes.length === 1 &&
    hourRaw === '*' &&
    domRaw === '*' &&
    monthRaw === '*' &&
    dowRaw === '*'
  ) {
    const m = pad2(parsed.minutes[0]!);
    return m === '00'
      ? isEn
        ? 'Every hour'
        : '每小时整点'
      : isEn
        ? `Every hour at :${m}`
        : `每小时 :${m}`;
  }

  if (parsed.minutes.length === 1 && parsed.hours.length === 1 && monthRaw === '*') {
    const time = `${pad2(parsed.hours[0]!)}:${pad2(parsed.minutes[0]!)}`;
    if (domRaw === '*' && dowRaw === '*') {
      return isEn ? `Daily at ${time}` : `每天 ${time}`;
    }
    if (domRaw === '*' && !parsed.dowWildcard) {
      if (dowRaw === '1-5') {
        return isEn ? `Weekdays at ${time}` : `工作日 ${time}`;
      }
      if (dowRaw === '0,6' || dowRaw === '6,0' || dowRaw === '6,7') {
        return isEn ? `Weekends at ${time}` : `周末 ${time}`;
      }
      const names = parsed.daysOfWeek
        .map((d) => (isEn ? DOW_LABELS_EN[d] : DOW_LABELS_ZH[d]))
        .join(isEn ? ', ' : '、');
      return isEn ? `Every ${names} at ${time}` : `每${names} ${time}`;
    }
    if (!parsed.domWildcard && dowRaw === '*') {
      const days = parsed.daysOfMonth.join(isEn ? ', ' : '、');
      return isEn ? `Monthly on day ${days} at ${time}` : `每月 ${days} 日 ${time}`;
    }
  }

  return parsed.normalized;
}
