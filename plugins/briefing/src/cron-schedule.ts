export class BriefingScheduleError extends Error {
  readonly code: string;

  constructor(message: string, code = 'invalid_cron_expression') {
    super(message);
    this.name = 'BriefingScheduleError';
    this.code = code;
  }
}

export interface ParsedCronExpression {
  raw: string;
  normalized: string;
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

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_SEARCH_YEARS = 5;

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
    throw new BriefingScheduleError(`Invalid IANA timezone "${trimmed}".`, 'invalid_timezone');
  }
  return trimmed;
}

function parseIntStrict(raw: string, fieldName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new BriefingScheduleError(`Invalid ${fieldName} token "${raw}".`);
  }
  return Number.parseInt(raw, 10);
}

function parseField(raw: string, spec: FieldSpec): { values: Set<number>; wildcard: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new BriefingScheduleError(`Empty ${spec.name} field in cron expression.`);
  }
  const values = new Set<number>();
  const wildcard = trimmed === '*';
  for (const part of trimmed.split(',')) {
    const slashParts = part.split('/');
    if (slashParts.length > 2) {
      throw new BriefingScheduleError(`Invalid step syntax "${part}" in ${spec.name}.`);
    }
    const base = slashParts[0]!;
    const step = slashParts[1] !== undefined ? parseIntStrict(slashParts[1], spec.name) : 1;
    if (step < 1 || step > spec.max) {
      throw new BriefingScheduleError(`Invalid step "${step}" in ${spec.name}.`);
    }
    let start: number;
    let end: number;
    if (base === '*') {
      start = spec.min;
      end = spec.allowSevenAsZero ? 6 : spec.max;
    } else if (base.includes('-')) {
      const rangeParts = base.split('-');
      if (rangeParts.length !== 2) {
        throw new BriefingScheduleError(`Invalid range "${base}" in ${spec.name}.`);
      }
      start = parseIntStrict(rangeParts[0]!, spec.name);
      end = parseIntStrict(rangeParts[1]!, spec.name);
      if (start > end) {
        throw new BriefingScheduleError(`Descending range "${base}" in ${spec.name}.`);
      }
    } else {
      start = parseIntStrict(base, spec.name);
      end = slashParts[1] !== undefined ? (spec.allowSevenAsZero ? 6 : spec.max) : start;
    }
    if (start < spec.min || end > spec.max) {
      throw new BriefingScheduleError(
        `Value out of bounds (${spec.min}-${spec.max}) in ${spec.name}: "${part}".`,
      );
    }
    for (let v = start; v <= end; v += step) {
      values.add(spec.allowSevenAsZero && v === 7 ? 0 : v);
    }
  }
  if (values.size === 0) {
    throw new BriefingScheduleError(`Field ${spec.name} matched no values.`);
  }
  return { values, wildcard };
}

export function parseCronExpression(raw: string): ParsedCronExpression {
  const normalized = raw.trim().replace(/\s+/g, ' ');
  const parts = normalized.split(' ');
  if (parts.length !== 5) {
    throw new BriefingScheduleError(
      `Expected 5-field cron expression (minute hour day-of-month month day-of-week), got ${parts.length} fields.`,
    );
  }
  const minute = parseField(parts[0]!, MINUTE_SPEC);
  const hour = parseField(parts[1]!, HOUR_SPEC);
  const dom = parseField(parts[2]!, DOM_SPEC);
  const month = parseField(parts[3]!, MONTH_SPEC);
  const dow = parseField(parts[4]!, DOW_SPEC);
  return {
    raw,
    normalized,
    minuteSet: minute.values,
    hourSet: hour.values,
    domSet: dom.values,
    monthSet: month.values,
    dowSet: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number;
}

function zonedParts(ms: number, formatter: Intl.DateTimeFormat): ZonedParts {
  const parts = formatter.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') dow = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, dow };
}

function matchesDay(parsed: ParsedCronExpression, day: number, dow: number): boolean {
  const domMatch = parsed.domSet.has(day);
  const dowMatch = parsed.dowSet.has(dow);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  return domMatch || dowMatch;
}

export function nextCronRun(
  exprOrParsed: string | ParsedCronExpression,
  timezone: string,
  fromMs = Date.now(),
): string {
  const parsed =
    typeof exprOrParsed === 'string' ? parseCronExpression(exprOrParsed) : exprOrParsed;
  const tz = validateTimezone(timezone);
  const formatter = getFormatter(tz);
  const startMs = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limitMs = startMs + MAX_SEARCH_YEARS * 366 * DAY_MS;

  let cursor = startMs;
  while (cursor <= limitMs) {
    const p = zonedParts(cursor, formatter);
    if (!parsed.monthSet.has(p.month) || !matchesDay(parsed, p.day, p.dow)) {
      // Advance by ~23h to skip quickly across non-matching days without overshooting DST changes.
      const remainingMinutesInDay = (23 - p.hour) * 60 + (60 - p.minute);
      cursor += Math.max(1, remainingMinutesInDay) * MINUTE_MS;
      continue;
    }
    if (!parsed.hourSet.has(p.hour)) {
      const remainingMinutesInHour = 60 - p.minute;
      cursor += Math.max(1, remainingMinutesInHour) * MINUTE_MS;
      continue;
    }
    if (parsed.minuteSet.has(p.minute)) {
      return new Date(cursor).toISOString();
    }
    cursor += MINUTE_MS;
  }
  throw new BriefingScheduleError(
    `No matching run found for cron "${parsed.normalized}" within ${MAX_SEARCH_YEARS} years.`,
  );
}

export function dailyTimeToCron(hhmm: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) {
    throw new BriefingScheduleError(`Invalid daily time "${hhmm}"; expected HH:MM.`);
  }
  const hour = Number.parseInt(match[1]!, 10);
  const minute = Number.parseInt(match[2]!, 10);
  return `${minute} ${hour} * * *`;
}

export function computeNextScheduledDigest(
  schedule: {
    morningEnabled: boolean;
    morningTime: string;
    eveningEnabled: boolean;
    eveningTime: string;
    customCron?: string;
    timezone: string;
  },
  fromMs = Date.now(),
): { trigger: 'morning' | 'evening' | 'custom_cron'; nextRunAt: string; nextRunMs: number } | null {
  const candidates: Array<{
    trigger: 'morning' | 'evening' | 'custom_cron';
    nextRunAt: string;
    nextRunMs: number;
  }> = [];
  if (schedule.morningEnabled) {
    const iso = nextCronRun(dailyTimeToCron(schedule.morningTime), schedule.timezone, fromMs);
    candidates.push({ trigger: 'morning', nextRunAt: iso, nextRunMs: Date.parse(iso) });
  }
  if (schedule.eveningEnabled) {
    const iso = nextCronRun(dailyTimeToCron(schedule.eveningTime), schedule.timezone, fromMs);
    candidates.push({ trigger: 'evening', nextRunAt: iso, nextRunMs: Date.parse(iso) });
  }
  if (schedule.customCron?.trim()) {
    const iso = nextCronRun(schedule.customCron.trim(), schedule.timezone, fromMs);
    candidates.push({ trigger: 'custom_cron', nextRunAt: iso, nextRunMs: Date.parse(iso) });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.nextRunMs - b.nextRunMs);
  return candidates[0]!;
}
