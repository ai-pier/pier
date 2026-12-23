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

  return {
    values: [...values].sort((a, b) => a - b),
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

export function cronDayMatches(parsed: ParsedCronExpression, dom: number, dow: number): boolean {
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return parsed.dowSet.has(dow);
  if (parsed.dowWildcard) return parsed.domSet.has(dom);
  // Standard Vixie Cron semantics: when both DOM and DOW are restricted, either matches.
  return parsed.domSet.has(dom) || parsed.dowSet.has(dow);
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

  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = parsed.normalized.split(' ');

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
      if (dowRaw === '1-5') return isEn ? `Weekdays at ${time}` : `工作日 ${time}`;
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
