import { isAbsolute } from 'node:path';
import { agentIdPattern, PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  cronKinds,
  cronLimits,
  cronMisfirePolicies,
  cronTargetModes,
  type CreateCronJobInput,
  type CronJob,
  type CronMisfirePolicy,
} from './model.ts';
import { truncateCronError } from './retry-policy.ts';
import {
  computeNextRunAt,
  CronScheduleError,
  parseCronExpression,
  validateRunAt,
  validateTimezone,
} from './schedule.ts';

const ELEVATED_PERMISSION_MODES = new Set([
  'full-access',
  'bypassPermissions',
  'turbo',
  'danger-full-access',
]);

export function cronErrorMessageOf(err: unknown): string {
  if (err instanceof Error && err.message) return truncateCronError(err.message);
  return truncateCronError(String(err));
}

export function cronErrorCodeOf(err: unknown): string {
  if (err instanceof PierError) return err.code;
  if (err instanceof CronScheduleError) return err.code;
  return 'cron_execution_failed';
}

export async function validateCronPermissionMode(
  host: PierPluginServerHost,
  allowElevatedPermissionModes: boolean,
  agent: string,
  deviceId: string | null,
  permissionMode: string | null,
): Promise<string | null> {
  if (!permissionMode) return null;
  const trimmed = permissionMode.trim();
  if (!trimmed) return null;
  if (trimmed.length > cronLimits.maxPermissionModeChars) {
    throw new PierError(
      'invalid_request',
      `permissionMode exceeds ${cronLimits.maxPermissionModeChars} characters.`,
      400,
    );
  }

  if (!allowElevatedPermissionModes && ELEVATED_PERMISSION_MODES.has(trimmed)) {
    throw new PierError(
      'permission_escalation_denied',
      `Permission mode "${trimmed}" requires interactive confirmation and is blocked for unattended cron jobs.`,
      403,
    );
  }

  try {
    const supported = await host.permissionModes(agent, deviceId ?? undefined);
    if (supported.length > 0) {
      const matched = supported.find((mode) => mode.id === trimmed);
      if (!matched) {
        throw new PierError(
          'invalid_permission_mode',
          `Runtime "${agent}" does not support permission mode "${trimmed}".`,
          400,
        );
      }
      if (!allowElevatedPermissionModes && matched.requiresConfirmation) {
        throw new PierError(
          'permission_escalation_denied',
          `Permission mode "${trimmed}" requires interactive confirmation and is blocked for unattended cron jobs.`,
          403,
        );
      }
    }
  } catch (err) {
    if (err instanceof PierError) {
      if (
        err.code === 'invalid_permission_mode' ||
        err.code === 'permission_escalation_denied' ||
        err.code === 'device_not_found'
      ) {
        throw err;
      }
    }
    // If a remote device is temporarily offline during edit, keep our static elevation check above.
  }

  return trimmed;
}

export interface NormalizeCronJobSpecInput {
  name: string;
  enabled: boolean;
  kind: CreateCronJobInput['kind'];
  cron: string | null;
  runAt: string | null;
  timezone?: string;
  targetMode: CreateCronJobInput['targetMode'];
  sessionId: string | null;
  agent: string | null;
  cwd: string | null;
  deviceId: string | null;
  prompt: string;
  permissionMode: string | null;
  maxRuns: number | null;
  misfirePolicy: CronMisfirePolicy;
  runCount: number;
}

export async function normalizeCronJobSpec(
  deps: {
    host: PierPluginServerHost;
    now: () => number;
    allowElevatedPermissionModes: boolean;
  },
  input: NormalizeCronJobSpecInput,
  existing?: CronJob,
) {
  const name = input.name.trim();
  if (!name || name.length > cronLimits.maxNameChars) {
    throw new PierError(
      'invalid_request',
      `Job name must be between 1 and ${cronLimits.maxNameChars} characters.`,
      400,
    );
  }

  const prompt = input.prompt.trim();
  if (!prompt || prompt.length > cronLimits.maxPromptChars) {
    throw new PierError(
      'invalid_request',
      `Prompt must be between 1 and ${cronLimits.maxPromptChars} characters.`,
      400,
    );
  }

  if (!cronKinds.includes(input.kind)) {
    throw new PierError('invalid_request', `Invalid schedule kind "${String(input.kind)}".`, 400);
  }
  if (!cronTargetModes.includes(input.targetMode)) {
    throw new PierError(
      'invalid_request',
      `Invalid targetMode "${String(input.targetMode)}".`,
      400,
    );
  }
  if (!cronMisfirePolicies.includes(input.misfirePolicy)) {
    throw new PierError(
      'invalid_request',
      `Invalid misfirePolicy "${String(input.misfirePolicy)}".`,
      400,
    );
  }

  let timezone: string;
  try {
    timezone = validateTimezone(input.timezone);
  } catch (err) {
    throw new PierError(cronErrorCodeOf(err), cronErrorMessageOf(err), 400);
  }

  let cron: string | null = null;
  let runAt: string | null = null;
  const nowMs = deps.now();

  if (input.kind === 'cron') {
    if (!input.cron || !input.cron.trim()) {
      throw new PierError(
        'invalid_cron_expression',
        'Recurring cron job requires a 5-field cron expression.',
        400,
      );
    }
    if (input.cron.trim().length > cronLimits.maxCronExprChars) {
      throw new PierError(
        'invalid_cron_expression',
        `Cron expression exceeds ${cronLimits.maxCronExprChars} characters.`,
        400,
      );
    }
    try {
      cron = parseCronExpression(input.cron).normalized;
    } catch (err) {
      throw new PierError(cronErrorCodeOf(err), cronErrorMessageOf(err), 400);
    }
  } else {
    if (!input.runAt || !input.runAt.trim()) {
      throw new PierError(
        'invalid_run_at',
        'One-shot job requires an ISO 8601 runAt timestamp.',
        400,
      );
    }
    try {
      runAt = validateRunAt(input.runAt);
    } catch (err) {
      throw new PierError(cronErrorCodeOf(err), cronErrorMessageOf(err), 400);
    }
    if (
      input.enabled &&
      (!existing?.enabled || existing.runAt !== runAt) &&
      Date.parse(runAt) <= nowMs
    ) {
      throw new PierError(
        'invalid_run_at',
        'One-shot job runAt must be in the future when enabled.',
        400,
      );
    }
  }

  const maxRuns: number | null = input.maxRuns;
  if (maxRuns !== null) {
    if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > cronLimits.maxRunsValue) {
      throw new PierError(
        'invalid_request',
        `maxRuns must be an integer between 1 and ${cronLimits.maxRunsValue}.`,
        400,
      );
    }
    if (input.enabled && input.runCount >= maxRuns) {
      throw new PierError(
        'cron_max_runs_reached',
        `Job has already completed ${input.runCount}/${maxRuns} runs; increase maxRuns before enabling.`,
        409,
      );
    }
  }

  let sessionId: string | null = null;
  let agent: string | null = null;
  let cwd: string | null = null;
  let deviceId: string | null = null;
  let permissionMode: string | null = null;

  if (input.targetMode === 'existing-session') {
    const sid = input.sessionId?.trim();
    if (!sid || sid.length > cronLimits.maxSessionIdChars) {
      throw new PierError(
        'invalid_request',
        'Target mode "existing-session" requires a valid sessionId.',
        400,
      );
    }
    if (input.permissionMode?.trim()) {
      throw new PierError(
        'permission_escalation_denied',
        'Existing-session cron jobs cannot override or escalate the target session permission mode.',
        403,
      );
    }
    sessionId = sid;
  } else {
    const nextAgent = input.agent?.trim();
    if (!nextAgent || !agentIdPattern.test(nextAgent)) {
      throw new PierError(
        'invalid_request',
        'Target mode "new-session" requires a valid runtime agent ID.',
        400,
      );
    }
    const nextCwd = input.cwd?.trim();
    if (!nextCwd || !isAbsolute(nextCwd) || nextCwd.length > cronLimits.maxCwdChars) {
      throw new PierError(
        'invalid_request',
        'Target mode "new-session" requires an absolute cwd path.',
        400,
      );
    }
    const nextDevice = input.deviceId?.trim() || null;
    if (nextDevice && nextDevice.length > cronLimits.maxDeviceIdChars) {
      throw new PierError(
        'invalid_request',
        `deviceId exceeds ${cronLimits.maxDeviceIdChars} characters.`,
        400,
      );
    }
    agent = nextAgent;
    cwd = nextCwd;
    deviceId = nextDevice;
    permissionMode = await validateCronPermissionMode(
      deps.host,
      deps.allowElevatedPermissionModes,
      agent,
      deviceId,
      input.permissionMode,
    );
  }

  // Compare canonical values once, including when the editor posts the full form.
  const scheduleChanged =
    !existing ||
    input.enabled !== existing.enabled ||
    input.kind !== existing.kind ||
    cron !== existing.cron ||
    runAt !== existing.runAt ||
    (input.kind === 'cron' && timezone !== existing.timezone);
  let nextRunAt: string | null = null;
  try {
    if (scheduleChanged)
      nextRunAt = computeNextRunAt(
        {
          enabled: input.enabled,
          kind: input.kind,
          cron,
          runAt,
          timezone,
          maxRuns,
          runCount: input.runCount,
        },
        nowMs,
      );
  } catch (err) {
    throw new PierError(cronErrorCodeOf(err), cronErrorMessageOf(err), 400);
  }

  return {
    scheduleChanged,
    spec: {
      name,
      enabled: input.enabled,
      kind: input.kind,
      cron,
      runAt,
      timezone,
      targetMode: input.targetMode,
      sessionId,
      agent,
      cwd,
      deviceId,
      prompt,
      permissionMode,
      maxRuns,
      misfirePolicy: input.misfirePolicy,
      nextRunAt,
      nowIso: new Date(nowMs).toISOString(),
    },
  };
}
