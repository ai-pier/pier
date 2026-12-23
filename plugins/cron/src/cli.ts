import { type Command, Option } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { CronClient } from './client.ts';
import { formatJobDetail, formatJobsTable, formatRunsTable } from './cli-format.ts';
import {
  cronKinds,
  cronMisfirePolicies,
  cronTargetModes,
  type CreateCronJobInput,
  type CronJobKind,
  type CronMisfirePolicy,
  type CronTargetMode,
  type UpdateCronJobInput,
} from './model.ts';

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

function parseBoolOption(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  throw new PierPluginCliError(
    'invalid_request',
    `Option ${flagName} must be true or false, got "${raw}".`,
    { exitCode: 2, recoverable: true },
  );
}

interface CronUpdateCliOptions {
  name?: string;
  enabled?: string;
  kind?: CronJobKind;
  schedule?: string;
  cron?: string;
  at?: string;
  runAt?: string;
  timezone?: string;
  targetMode?: CronTargetMode;
  session?: string;
  agent?: string;
  cwd?: string;
  device?: string;
  clearDevice?: boolean;
  prompt?: string;
  permissionMode?: string;
  clearPermissionMode?: boolean;
  maxRuns?: string;
  clearMaxRuns?: boolean;
  misfire?: CronMisfirePolicy;
  json?: boolean;
}

function buildUpdatePayload(opts: CronUpdateCliOptions): UpdateCronJobInput {
  if (opts.schedule !== undefined && opts.cron !== undefined && opts.schedule !== opts.cron) {
    throw new PierPluginCliError(
      'invalid_request',
      'Options --schedule and --cron disagree; pass only one.',
      { exitCode: 2, recoverable: true },
    );
  }
  if (opts.at !== undefined && opts.runAt !== undefined && opts.at !== opts.runAt) {
    throw new PierPluginCliError(
      'invalid_request',
      'Options --at and --run-at disagree; pass only one.',
      { exitCode: 2, recoverable: true },
    );
  }
  const cronExpr = opts.schedule ?? opts.cron;
  const runAtExpr = opts.at ?? opts.runAt;
  if (cronExpr !== undefined && runAtExpr !== undefined) {
    throw new PierPluginCliError(
      'invalid_request',
      'Options --schedule/--cron and --at/--run-at are mutually exclusive.',
      { exitCode: 2, recoverable: true },
    );
  }
  if (opts.device !== undefined && opts.clearDevice) {
    throw new PierPluginCliError(
      'invalid_request',
      'Options --device and --clear-device are mutually exclusive.',
      { exitCode: 2, recoverable: true },
    );
  }
  if (opts.permissionMode !== undefined && opts.clearPermissionMode) {
    throw new PierPluginCliError(
      'invalid_request',
      'Options --permission-mode and --clear-permission-mode are mutually exclusive.',
      { exitCode: 2, recoverable: true },
    );
  }
  if (opts.maxRuns !== undefined && opts.clearMaxRuns) {
    throw new PierPluginCliError(
      'invalid_request',
      'Options --max-runs and --clear-max-runs are mutually exclusive.',
      { exitCode: 2, recoverable: true },
    );
  }

  const hasSession = opts.session !== undefined;
  const hasNewTarget = opts.agent !== undefined || opts.cwd !== undefined;
  if (hasSession && hasNewTarget) {
    throw new PierPluginCliError(
      'invalid_request',
      'Use either --session <id> OR --agent/--cwd, not both.',
      { exitCode: 2, recoverable: true },
    );
  }

  const patch: UpdateCronJobInput = {};
  if (opts.name !== undefined) patch.name = opts.name;
  if (opts.enabled !== undefined) patch.enabled = parseBoolOption(opts.enabled, '--enabled');
  if (opts.kind !== undefined) patch.kind = opts.kind;
  if (cronExpr !== undefined) {
    patch.cron = cronExpr;
    if (opts.kind === undefined) {
      patch.kind = 'cron';
      patch.runAt = null;
    }
  }
  if (runAtExpr !== undefined) {
    patch.runAt = runAtExpr;
    if (opts.kind === undefined) {
      patch.kind = 'once';
      patch.cron = null;
    }
  }
  if (opts.timezone !== undefined) patch.timezone = opts.timezone;
  if (opts.targetMode !== undefined) {
    patch.targetMode = opts.targetMode;
  } else if (hasSession) {
    patch.targetMode = 'existing-session';
  } else if (hasNewTarget) {
    patch.targetMode = 'new-session';
  }
  if (opts.session !== undefined) patch.sessionId = opts.session;
  if (opts.agent !== undefined) patch.agent = opts.agent;
  if (opts.cwd !== undefined) patch.cwd = opts.cwd;
  if (opts.clearDevice) patch.deviceId = null;
  else if (opts.device !== undefined) patch.deviceId = opts.device;
  if (opts.prompt !== undefined) patch.prompt = opts.prompt;
  if (opts.clearPermissionMode) patch.permissionMode = null;
  else if (opts.permissionMode !== undefined) patch.permissionMode = opts.permissionMode;
  if (opts.clearMaxRuns) patch.maxRuns = null;
  else if (opts.maxRuns !== undefined) {
    patch.maxRuns =
      opts.maxRuns.trim().toLowerCase() === 'null'
        ? null
        : parsePositiveIntOption(opts.maxRuns, '--max-runs');
  }
  if (opts.misfire !== undefined) patch.misfirePolicy = opts.misfire;

  if (Object.keys(patch).length === 0) {
    throw new PierPluginCliError(
      'invalid_request',
      'Specify at least one field to update (run `pier cron update --help` for options).',
      { exitCode: 2, recoverable: true },
    );
  }
  return patch;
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
    .addOption(new Option('--kind <kind>', 'Filter by schedule kind').choices([...cronKinds]))
    .option('--json', 'Output structured JSON')
    .action(
      async (
        opts: {
          enabled?: boolean;
          disabled?: boolean;
          session?: string;
          kind?: CronJobKind;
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
    .command('show <id>')
    .description('Show full configuration and status for a scheduled job')
    .option('--json', 'Output structured JSON')
    .action(async (id: string, opts: { json?: boolean }, cmd: Command) => {
      try {
        const res = await client().get(id);
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else process.stdout.write(formatJobDetail(res.job));
      } catch (err) {
        mapClientError(err);
      }
    });

  cronCmd
    .command('add')
    .description('Create a recurring 5-field Cron job or one-shot scheduled job')
    .requiredOption('--name <name>', 'Descriptive job name')
    .option('--cron <expr>', '5-field Cron expression ("minute hour dom month dow")')
    .option('--schedule <expr>', '5-field Cron expression (alias for --cron)')
    .option('--at <iso>', 'One-shot ISO 8601 timestamp with timezone')
    .option('--run-at <iso>', 'One-shot ISO 8601 timestamp (alias for --at)')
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
          schedule?: string;
          at?: string;
          runAt?: string;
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
        if (opts.schedule !== undefined && opts.cron !== undefined && opts.schedule !== opts.cron) {
          throw new PierPluginCliError(
            'invalid_request',
            'Options --schedule and --cron disagree; pass only one.',
            { exitCode: 2, recoverable: true },
          );
        }
        if (opts.at !== undefined && opts.runAt !== undefined && opts.at !== opts.runAt) {
          throw new PierPluginCliError(
            'invalid_request',
            'Options --at and --run-at disagree; pass only one.',
            { exitCode: 2, recoverable: true },
          );
        }
        const cronExpr = opts.schedule ?? opts.cron;
        const runAtExpr = opts.at ?? opts.runAt;
        if (Boolean(cronExpr) === Boolean(runAtExpr)) {
          throw new PierPluginCliError(
            'invalid_request',
            'Specify exactly one of --cron/--schedule "<expr>" or --at/--run-at "<iso-timestamp>".',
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
          kind: cronExpr ? 'cron' : 'once',
          ...(cronExpr ? { cron: cronExpr } : { runAt: runAtExpr }),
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
    .command('update <id>')
    .description('Update fields of an existing scheduled job without deleting and recreating it')
    .option('--name <name>', 'New descriptive job name')
    .option('--enabled <bool>', 'Enable or pause the job (true|false)')
    .addOption(new Option('--kind <kind>', 'Schedule kind').choices([...cronKinds]))
    .option('--schedule <expr>', '5-field Cron expression (alias for --cron)')
    .option('--cron <expr>', '5-field Cron expression')
    .option('--at <iso>', 'One-shot ISO 8601 timestamp with timezone')
    .option('--run-at <iso>', 'One-shot ISO 8601 timestamp (alias for --at)')
    .option('--tz, --timezone <iana>', 'IANA timezone (e.g. UTC, Asia/Shanghai)')
    .addOption(
      new Option('--target-mode <mode>', 'Execution target mode').choices([...cronTargetModes]),
    )
    .option('--session <sessionId>', 'Deliver to an existing Pier session')
    .option('--agent <agent>', 'Runtime agent ID for new-session mode')
    .option('--cwd <path>', 'Absolute working directory for new-session mode')
    .option('--device <deviceId>', 'Device ID for new-session mode')
    .option('--clear-device', 'Clear target device ID (set to null)')
    .option('--prompt <text>', 'Prompt text delivered when triggered')
    .option('--permission-mode <mode>', 'Non-elevated permission mode for new-session mode')
    .option('--clear-permission-mode', 'Clear permission mode (set to null)')
    .option('--max-runs <n>', 'Automatically pause after N executions (or "null" to clear)')
    .option('--clear-max-runs', 'Clear max-runs limit (set to null)')
    .addOption(
      new Option('--misfire <policy>', 'Misfire policy after sleep/restart').choices([
        ...cronMisfirePolicies,
      ]),
    )
    .option('--json', 'Output structured JSON')
    .action(async (id: string, opts: CronUpdateCliOptions, cmd: Command) => {
      const payload = buildUpdatePayload(opts);
      try {
        const res = await client().update(id, payload);
        const asJson = Boolean(opts.json || cmd.optsWithGlobals().json);
        if (asJson) output(res);
        else {
          process.stdout.write(
            `Updated cron job ${res.job.id} (${res.job.name}) — next run: ${res.job.nextRunAt ?? 'paused'}\n`,
          );
        }
      } catch (err) {
        mapClientError(err);
      }
    });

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
