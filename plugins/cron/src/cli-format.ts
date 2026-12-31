import type { CronJob, CronRun } from './model.ts';
import { describeCron } from './schedule.ts';

function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  const formatRow = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  return [formatRow(headers), sep, ...rows.map(formatRow)].join('\n') + '\n';
}

function shortText(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return value.slice(0, maxLen - 1) + '…';
}

export function formatJobsTable(jobs: readonly CronJob[]): string {
  if (jobs.length === 0) return 'No scheduled cron jobs.\n';
  return renderTable(
    ['ID', 'NAME', 'STATE', 'SCHEDULE', 'NEXT RUN', 'LAST', 'TARGET'],
    jobs.map((job) => [
      shortText(job.id, 14),
      shortText(job.name, 22),
      job.enabled ? 'enabled' : 'paused',
      job.kind === 'cron'
        ? `${job.cron ?? ''} (${describeCron(job.cron ?? '', 'en')})`
        : `once @ ${job.runAt ?? ''}`,
      job.nextRunAt ?? '—',
      job.lastStatus ?? 'never',
      job.targetMode === 'existing-session'
        ? shortText(job.sessionId ?? '', 24)
        : `new:${job.agent ?? ''}`,
    ]),
  );
}

export function formatJobDetail(job: CronJob): string {
  const schedule =
    job.kind === 'cron'
      ? `${job.cron ?? ''} (${describeCron(job.cron ?? '', 'en')})`
      : `once @ ${job.runAt ?? ''}`;
  const target =
    job.targetMode === 'existing-session'
      ? `existing-session (${job.sessionId ?? '—'})`
      : `new-session (agent=${job.agent ?? '—'}, cwd=${job.cwd ?? '—'}${job.deviceId ? `, device=${job.deviceId}` : ''}${job.permissionMode ? `, permissionMode=${job.permissionMode}` : ''})`;
  const lines = [
    `Job: ${job.id} (${job.name})`,
    `State: ${job.enabled ? 'enabled' : 'paused'} · Kind: ${job.kind} · Misfire: ${job.misfirePolicy}`,
    `Schedule: ${schedule} · Timezone: ${job.timezone}`,
    `Target: ${target}`,
    `Runs: ${job.runCount}${job.maxRuns !== null ? ` / ${job.maxRuns}` : ''}${(job.retryCount ?? 0) > 0 ? ` · Retries: ${job.retryCount}` : ''} · Next: ${job.nextRunAt ?? '—'} · Last: ${job.lastStatus ?? 'never'}${job.lastRunAt ? ` (${job.lastRunAt})` : ''}`,
  ];
  if (job.lastError) {
    lines.push(`Last Error: ${job.lastError}`);
  }
  lines.push(`Prompt: ${job.prompt}`);
  return lines.join('\n') + '\n';
}

export function formatRunsTable(jobId: string, runs: readonly CronRun[]): string {
  if (runs.length === 0) return `No run history for job ${jobId}.\n`;
  return renderTable(
    ['RUN ID', 'TRIGGER', 'STATUS', 'STARTED', 'DURATION', 'SESSION', 'ERROR'],
    runs.map((run) => [
      shortText(run.id, 12),
      run.trigger,
      run.status,
      run.startedAt,
      run.durationMs !== null ? `${run.durationMs}ms` : '—',
      run.sessionId ? shortText(run.sessionId, 20) : '—',
      run.error ? shortText(run.error, 40) : '',
    ]),
  );
}
