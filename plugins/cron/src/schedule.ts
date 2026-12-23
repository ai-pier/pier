import {
  CronScheduleError,
  describeCron,
  getDefaultTimezone,
  isValidTimezone,
  nextCronRun,
  parseCronExpression,
  validateTimezone,
  type NextCronRunOptions,
  type ParsedCronExpression,
} from '@ai-pier/core';
import type { CronJobKind } from './model.ts';

export {
  CronScheduleError,
  describeCron,
  getDefaultTimezone,
  isValidTimezone,
  nextCronRun,
  parseCronExpression,
  validateTimezone,
  type NextCronRunOptions,
  type ParsedCronExpression,
};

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
    return validateRunAt(schedule.runAt);
  }

  if (!schedule.cron) return null;
  const nextMs = nextCronRun(schedule.cron, afterMs, schedule.timezone);
  return new Date(nextMs).toISOString();
}
