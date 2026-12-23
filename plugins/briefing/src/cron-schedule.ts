import {
  CronScheduleError,
  describeCron,
  getDefaultTimezone,
  isValidTimezone,
  nextCronRun as nextCronRunMs,
  parseCronExpression,
  validateTimezone,
  type NextCronRunOptions,
  type ParsedCronExpression,
} from '@ai-pier/core';

export {
  CronScheduleError as BriefingScheduleError,
  describeCron,
  getDefaultTimezone,
  isValidTimezone,
  parseCronExpression,
  validateTimezone,
  type NextCronRunOptions,
  type ParsedCronExpression,
};

export function nextCronRun(
  exprOrParsed: string | ParsedCronExpression,
  timezone: string,
  fromMs = Date.now(),
  options?: NextCronRunOptions,
): string {
  const nextMs = nextCronRunMs(exprOrParsed, fromMs, timezone, options);
  return new Date(nextMs).toISOString();
}

export function dailyTimeToCron(hhmm: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) {
    throw new CronScheduleError(`Invalid daily time "${hhmm}"; expected HH:MM.`);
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
    const nextRunMs = nextCronRunMs(
      dailyTimeToCron(schedule.morningTime),
      fromMs,
      schedule.timezone,
    );
    candidates.push({
      trigger: 'morning',
      nextRunAt: new Date(nextRunMs).toISOString(),
      nextRunMs,
    });
  }
  if (schedule.eveningEnabled) {
    const nextRunMs = nextCronRunMs(
      dailyTimeToCron(schedule.eveningTime),
      fromMs,
      schedule.timezone,
    );
    candidates.push({
      trigger: 'evening',
      nextRunAt: new Date(nextRunMs).toISOString(),
      nextRunMs,
    });
  }
  if (schedule.customCron?.trim()) {
    const nextRunMs = nextCronRunMs(schedule.customCron.trim(), fromMs, schedule.timezone);
    candidates.push({
      trigger: 'custom_cron',
      nextRunAt: new Date(nextRunMs).toISOString(),
      nextRunMs,
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.nextRunMs - b.nextRunMs);
  return candidates[0]!;
}
