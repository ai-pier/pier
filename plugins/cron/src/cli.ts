import { type Command, Option } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { CronClient } from './client.ts';
import {
  cronMisfirePolicies,
  type CreateCronJobInput,
  type CronJob,
  type CronMisfirePolicy,
  type CronRun,
} from './model.ts';
import { describeCron } from './schedule.ts';

function mapClientError(err: unknown): never {
  if (err instanceof PierPluginCliError) throw err;
  if (err instanceof PierClientError) {
    const exitCode =
      err.status === 400
        ? 2
        : err.status === 404
          ? 3
          : err.status === 403
            ? 4
            : err.status === 409
              ? 5
              : 1;
    throw new PierPluginCliError(err.code || 'cron_request_failed', err.message, {
      exitCode,
      recoverable: err.status < 500,
      details: { status: err.status, requestId: err.requestId },
      cause: err,
    });
  }
  throw err;
}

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

function formatJobsTable(jobs: readonly CronJob[]): string {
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

function formatRunsTable(jobId: string, runs: readonly CronRun[]): string {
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

function parsePositiveIntOption(raw: string, flagName: string): number {
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    throw new PierPluginCliError(
      'invalid_request',
      `Option ${flagName} must be a positive integer, got "${raw}".`,
      { exitCode: 2, recoverable: true },
    );
  }
  return Number(raw.trim());
}

export function registerCli(ctx: PierPluginCliContext): void {
  const program = ctx.program as Command;
  const { output } = ctx;
  const client = () => new CronClient(ctx.client() as PierClient);

  const cronCmd = program
    .command('cron')
    .description('Manage scheduled Cron & one-shot automation jobs in AI Pier');

  cronCmd
    .command('list')
    .description('List scheduled automation jobs')
    .option('--enabled', 'Show only enabled jobs')
    .option('--disabled', 'Show only paused jobs')
    .option('--session <sessionId>', 'Filter by target session ID')
    .addOption(new Option('--kind <kind>', 'Filter by schedule kind').choices(['cron', 'once']))
    .option('--json', 'Output structured JSON')
    .action(
      async (
        opts: {
          enabled?: boolean;
          disabled?: boolean;
          session?: string;
          kind?: 'cron' | 'once';
          json?: boolean;
        },
        cmd: Command,
      ) => {
        if (opts.enabled && opts.disabled) {
          throw new PierPluginCliError(
            'invalid_request',
            'Options --enabled and --disabled are mutually exclusive.',
            { exitCode: 2, recoverable: true },
          );
        }
        try {
          const res = await client().list({
            ...(opts.enabled ? { enabled: true } : {}),
            ...(opts.disabled ? { enabled: false } : {}),
            ...(opts.session ? { sessionId: opts.session } : {}),
            ...(opts.kind ? { kind: opts.kind } : {}),
          });
          const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
          if (asJson) output(res);
          else process.stdout.write(formatJobsTable(res.jobs));
        } catch (err) {
          mapClientError(err);
        }
      },
    );

  cronCmd
    .command('add')
    .description('Create a recurring 5-field Cron job or one-shot scheduled job')
    .requiredOption('--name <name>', 'Descriptive job name')
    .option('--cron <expr>', '5-field Cron expression ("minute hour dom month dow")')
    .option('--at <iso>', 'One-shot ISO 8601 timestamp with timezone')
    .option('--tz, --timezone <iana>', 'Optional IANA timezone (e.g. UTC, Asia/Shanghai)')
    .requiredOption('--prompt <text>', 'Prompt text delivered when triggered')
    .option('--session <sessionId>', 'Deliver to an existing Pier session')
    .option('--agent <agent>', 'Runtime agent ID when creating a new session per run')
    .option('--cwd <path>', 'Absolute working directory when creating a new session')
    .option('--device <deviceId>', 'Optional device ID for new-session mode')
    .option('--permission-mode <mode>', 'Optional non-elevated permission mode for new-session')
    .option('--max-runs <n>', 'Automatically pause after N executions')
    .addOption(
      new Option('--misfire <policy>', 'Misfire policy after sleep/restart')
        .choices([...cronMisfirePolicies])
        .default('skip'),
    )
    .option('--paused', 'Create the job in paused state')
    .option('--json', 'Output structured JSON')
    .action(
      async (
        opts: {
          name: string;
          cron?: string;
          at?: string;
          timezone?: string;
          prompt: string;
          session?: string;
          agent?: string;
          cwd?: string;
          device?: string;
          permissionMode?: string;
          maxRuns?: string;
          misfire: CronMisfirePolicy;
          paused?: boolean;
          json?: boolean;
        },
        cmd: Command,
      ) => {
        if (Boolean(opts.cron) === Boolean(opts.at)) {
          throw new PierPluginCliError(
            'invalid_request',
            'Specify exactly one of --cron "<expr>" or --at "<iso-timestamp>".',
            { exitCode: 2, recoverable: true },
          );
        }

        const hasSession = Boolean(opts.session?.trim());
        const hasNewSession = Boolean(opts.agent?.trim() || opts.cwd?.trim());
        if (hasSession && hasNewSession) {
          throw new PierPluginCliError(
            'invalid_request',
            'Use either --session <id> OR --agent <agent> --cwd <path>, not both.',
            { exitCode: 2, recoverable: true },
          );
        }
        if (!hasSession && (!opts.agent?.trim() || !opts.cwd?.trim())) {
          throw new PierPluginCliError(
            'invalid_request',
            'Specify a target: either --session <sessionId> or both --agent <agent> and --cwd <abs-path>.',
            { exitCode: 2, recoverable: true },
          );
        }

        const payload: CreateCronJobInput = {
          name: opts.name,
          enabled: !opts.paused,
          kind: opts.cron ? 'cron' : 'once',
          ...(opts.cron ? { cron: opts.cron } : { runAt: opts.at }),
          ...(opts.timezone ? { timezone: opts.timezone } : {}),
          targetMode: hasSession ? 'existing-session' : 'new-session',
          ...(hasSession
            ? { sessionId: opts.session }
            : {
                agent: opts.agent,
                cwd: opts.cwd,
                ...(opts.device ? { deviceId: opts.device } : {}),
                ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
              }),
          prompt: opts.prompt,
          ...(opts.maxRuns ? { maxRuns: parsePositiveIntOption(opts.maxRuns, '--max-runs') } : {}),
          misfirePolicy: opts.misfire,
        };

        try {
          const res = await client().create(payload);
          const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
          if (asJson) output(res);
          else {
            process.stdout.write(
              `Created cron job ${res.job.id} (${res.job.name}) — next run: ${res.job.nextRunAt ?? 'paused'}\n`,
            );
          }
        } catch (err) {
          mapClientError(err);
        }
      },
    );

  cronCmd
    .command('pause <id>')
    .description('Pause an active scheduled job')
    .option('--json', 'Output structured JSON')
    .action(async (id: string, opts: { json?: boolean }, cmd: Command) => {
      try {
        const res = await client().update(id, { enabled: false });
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else process.stdout.write(`Paused cron job ${res.job.id} (${res.job.name})\n`);
      } catch (err) {
        mapClientError(err);
      }
    });

  cronCmd
    .command('resume <id>')
    .description('Resume a paused scheduled job')
    .option('--json', 'Output structured JSON')
    .action(async (id: string, opts: { json?: boolean }, cmd: Command) => {
      try {
        const res = await client().update(id, { enabled: true });
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else {
          process.stdout.write(
            `Resumed cron job ${res.job.id} (${res.job.name}) — next run: ${res.job.nextRunAt ?? '—'}\n`,
          );
        }
      } catch (err) {
        mapClientError(err);
      }
    });

  cronCmd
    .command('run <id>')
    .description('Trigger a scheduled job immediately')
    .option('--json', 'Output structured JSON')
    .action(async (id: string, opts: { json?: boolean }, cmd: Command) => {
      try {
        const res = await client().run(id);
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else {
          const detail = res.run.error ? ` (${res.run.error})` : '';
          process.stdout.write(
            `Run ${res.run.id} [${res.run.status}] in ${res.run.durationMs ?? 0}ms${detail}\n`,
          );
        }
        if (res.run.status === 'failed') {
          process.exitCode = 1;
        }
      } catch (err) {
        mapClientError(err);
      }
    });

  cronCmd
    .command('history <id>')
    .description('Show recent execution history for a job (up to 50 entries)')
    .option('--limit <n>', 'Maximum records to return (1-50)', '20')
    .option('--json', 'Output structured JSON')
    .action(async (id: string, opts: { limit: string; json?: boolean }, cmd: Command) => {
      const limit = parsePositiveIntOption(opts.limit, '--limit');
      try {
        const res = await client().history(id, limit);
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else process.stdout.write(formatRunsTable(res.jobId, res.runs));
      } catch (err) {
        mapClientError(err);
      }
    });

  cronCmd
    .command('remove <id>')
    .description('Delete a scheduled job and its execution history')
    .option('--json', 'Output structured JSON')
    .action(async (id: string, opts: { json?: boolean }, cmd: Command) => {
      try {
        const res = await client().remove(id);
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else process.stdout.write(`Removed cron job ${res.id}\n`);
      } catch (err) {
        mapClientError(err);
      }
    });
}
