import { randomUUID } from 'node:crypto';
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
  type CronPluginOptions,
  type CronRun,
  type CronRunPayloadSnapshot,
  type CronRunTrigger,
  type UpdateCronJobInput,
} from './model.ts';
import {
  computeNextRunAt,
  CronScheduleError,
  parseCronExpression,
  validateRunAt,
  validateTimezone,
} from './schedule.ts';
import { recoverRunningCronRuns } from './recovery.ts';
import { getCronRunPayload, snapshotJobPayload, type CronStoreLike } from './store-types.ts';

const DEFAULT_MISFIRE_GRACE_MS = 60_000;
const DEFAULT_MAX_TIMER_SLICE_MS = 3_600_000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
const ELEVATED_PERMISSION_MODES = new Set([
  'full-access',
  'bypassPermissions',
  'turbo',
  'danger-full-access',
]);

function truncateError(raw: string): string {
  const clean = raw.replace(/[\r\n]+/g, ' ').trim();
  if (clean.length <= cronLimits.maxErrorChars) return clean;
  return clean.slice(0, cronLimits.maxErrorChars - 1) + '…';
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error && err.message) return truncateError(err.message);
  return truncateError(String(err));
}

function errorCodeOf(err: unknown): string {
  if (err instanceof PierError) return err.code;
  if (err instanceof CronScheduleError) return err.code;
  return 'cron_execution_failed';
}

export interface CronEngineDiagnostics {
  running: boolean;
  closed: boolean;
  hasActiveTimer: boolean;
  scheduledForMs: number | null;
  inFlightJobIds: string[];
  activeExecutionCount: number;
}

export class CronEngine {
  private readonly store: CronStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly defaultMisfirePolicy: CronMisfirePolicy;
  private readonly misfireGraceMs: number;
  private readonly maxTimerSliceMs: number;
  private readonly now: () => number;
  private readonly allowElevatedPermissionModes: boolean;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private scheduledForMs: number | null = null;
  private started = false;
  private closed = false;
  private ticking = false;
  private readonly inFlightJobs = new Map<string, symbol>();
  private readonly activeExecutions = new Set<Promise<void>>();

  constructor(store: CronStoreLike, host: PierPluginServerHost, options: CronPluginOptions = {}) {
    this.store = store;
    this.host = host;
    this.defaultMisfirePolicy = options.defaultMisfirePolicy ?? 'skip';
    this.misfireGraceMs =
      options.misfireGraceMs !== undefined && Number.isFinite(options.misfireGraceMs)
        ? Math.max(0, options.misfireGraceMs)
        : DEFAULT_MISFIRE_GRACE_MS;
    this.maxTimerSliceMs =
      options.maxTimerSliceMs !== undefined && Number.isFinite(options.maxTimerSliceMs)
        ? Math.max(10, Math.min(MAX_NODE_TIMEOUT_MS, Math.trunc(options.maxTimerSliceMs)))
        : DEFAULT_MAX_TIMER_SLICE_MS;
    this.now = options.now ?? (() => Date.now());
    this.allowElevatedPermissionModes = Boolean(options.allowElevatedPermissionModes);
  }

  async start(): Promise<void> {
    if (this.closed || this.started) return;
    this.started = true;
    const { reconciledCount, runsToResume } = await recoverRunningCronRuns({
      store: this.store,
      host: this.host,
      now: this.now,
      misfireGraceMs: this.misfireGraceMs,
    });
    if (reconciledCount > 0) {
      this.host.log('warn', 'pier.cron.recovered_stale_runs', { count: reconciledCount });
    }
    for (const { job, run, payload } of runsToResume) {
      if (this.closed || this.store.isClosed()) break;
      const token = this.tryAcquireJobSlot(job.id);
      if (!token) continue;
      this.launchClaimedExecution(job, run, payload, token);
    }
    await this.armTimer();
  }

  private tryAcquireJobSlot(jobId: string): symbol | undefined {
    if (this.inFlightJobs.has(jobId)) return undefined;
    const token = Symbol(jobId);
    this.inFlightJobs.set(jobId, token);
    return token;
  }

  private releaseJobSlot(jobId: string, token: symbol): void {
    if (this.inFlightJobs.get(jobId) === token) {
      this.inFlightJobs.delete(jobId);
    }
  }

  diagnostics(): CronEngineDiagnostics {
    return {
      running: this.started && !this.closed,
      closed: this.closed,
      hasActiveTimer: this.timer !== undefined,
      scheduledForMs: this.scheduledForMs,
      inFlightJobIds: [...this.inFlightJobs.keys()],
      activeExecutionCount: this.activeExecutions.size,
    };
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.scheduledForMs = null;
  }

  armTimer(): Promise<void> {
    this.clearTimer();
    if (this.closed || !this.started || this.store.isClosed()) return Promise.resolve();
    const apply = (earliest: CronJob | undefined) => {
      if (this.closed || !this.started || this.store.isClosed()) return;
      if (!earliest || !earliest.nextRunAt) return;
      const targetMs = Date.parse(earliest.nextRunAt);
      if (!Number.isFinite(targetMs)) return;
      const rawDelay = targetMs - this.now();
      const delayMs = Math.max(0, Math.min(rawDelay, this.maxTimerSliceMs));
      this.scheduledForMs = targetMs;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.scheduledForMs = null;
        void this.tick();
      }, delayMs);
    };
    const earliestOrPromise = this.store.getEarliestScheduledJob();
    if (earliestOrPromise instanceof Promise) {
      return earliestOrPromise.then(apply);
    }
    apply(earliestOrPromise);
    return Promise.resolve();
  }

  private async validatePermissionMode(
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

    if (!this.allowElevatedPermissionModes && ELEVATED_PERMISSION_MODES.has(trimmed)) {
      throw new PierError(
        'permission_escalation_denied',
        `Permission mode "${trimmed}" requires interactive confirmation and is blocked for unattended cron jobs.`,
        403,
      );
    }

    try {
      const supported = await this.host.permissionModes(agent, deviceId ?? undefined);
      if (supported.length > 0) {
        const matched = supported.find((mode) => mode.id === trimmed);
        if (!matched) {
          throw new PierError(
            'invalid_permission_mode',
            `Runtime "${agent}" does not support permission mode "${trimmed}".`,
            400,
          );
        }
        if (!this.allowElevatedPermissionModes && matched.requiresConfirmation) {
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

  private async normalizeSpec(
    input: {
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
    },
    options: { requireFutureRunAt: boolean },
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
      throw new PierError(errorCodeOf(err), errorMessageOf(err), 400);
    }

    let cron: string | null = null;
    let runAt: string | null = null;
    const nowMs = this.now();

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
        throw new PierError(errorCodeOf(err), errorMessageOf(err), 400);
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
        throw new PierError(errorCodeOf(err), errorMessageOf(err), 400);
      }
      if (input.enabled && options.requireFutureRunAt && Date.parse(runAt) <= nowMs) {
        throw new PierError(
          'invalid_run_at',
          'One-shot job runAt must be in the future when enabled.',
          400,
        );
      }
    }

    let maxRuns: number | null = input.maxRuns;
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
      permissionMode = await this.validatePermissionMode(agent, deviceId, input.permissionMode);
    }

    let nextRunAt: string | null;
    try {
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
      throw new PierError(errorCodeOf(err), errorMessageOf(err), 400);
    }

    return {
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
    };
  }

  async createJob(input: CreateCronJobInput, ownerId: string | null = null): Promise<CronJob> {
    const normalized = await this.normalizeSpec(
      {
        name: input.name,
        enabled: input.enabled ?? true,
        kind: input.kind,
        cron: input.cron ?? null,
        runAt: input.runAt ?? null,
        timezone: input.timezone,
        targetMode: input.targetMode,
        sessionId: input.sessionId ?? null,
        agent: input.agent ?? null,
        cwd: input.cwd ?? null,
        deviceId: input.deviceId ?? null,
        prompt: input.prompt,
        permissionMode: input.permissionMode ?? null,
        maxRuns: input.maxRuns ?? null,
        misfirePolicy: input.misfirePolicy ?? this.defaultMisfirePolicy,
        runCount: 0,
      },
      { requireFutureRunAt: true },
    );

    const job = await this.store.insertJob({
      ...normalized,
      ownerId,
    });
    await this.armTimer();
    this.host.notifyWorkspaceChange();
    return job;
  }

  async updateJob(id: string, patch: UpdateCronJobInput): Promise<CronJob> {
    const existing = await this.store.requireJob(id);
    const nextKind = patch.kind ?? existing.kind;
    const nextTargetMode = patch.targetMode ?? existing.targetMode;
    const nextEnabled = patch.enabled ?? existing.enabled;

    const scheduleChanged =
      patch.kind !== undefined ||
      patch.cron !== undefined ||
      patch.runAt !== undefined ||
      patch.timezone !== undefined ||
      (patch.enabled === true && !existing.enabled);

    const normalized = await this.normalizeSpec(
      {
        name: patch.name ?? existing.name,
        enabled: nextEnabled,
        kind: nextKind,
        cron: patch.cron !== undefined ? patch.cron : nextKind === 'cron' ? existing.cron : null,
        runAt:
          patch.runAt !== undefined ? patch.runAt : nextKind === 'once' ? existing.runAt : null,
        timezone: patch.timezone ?? existing.timezone,
        targetMode: nextTargetMode,
        sessionId:
          patch.sessionId !== undefined
            ? patch.sessionId
            : nextTargetMode === 'existing-session'
              ? existing.sessionId
              : null,
        agent:
          patch.agent !== undefined
            ? patch.agent
            : nextTargetMode === 'new-session'
              ? existing.agent
              : null,
        cwd:
          patch.cwd !== undefined
            ? patch.cwd
            : nextTargetMode === 'new-session'
              ? existing.cwd
              : null,
        deviceId:
          patch.deviceId !== undefined
            ? patch.deviceId
            : nextTargetMode === 'new-session'
              ? existing.deviceId
              : null,
        prompt: patch.prompt ?? existing.prompt,
        permissionMode:
          patch.permissionMode !== undefined
            ? patch.permissionMode
            : nextTargetMode === 'new-session'
              ? existing.permissionMode
              : null,
        maxRuns: patch.maxRuns !== undefined ? patch.maxRuns : existing.maxRuns,
        misfirePolicy: patch.misfirePolicy ?? existing.misfirePolicy,
        runCount: existing.runCount,
      },
      { requireFutureRunAt: scheduleChanged },
    );

    const preservedNextRunAt =
      !scheduleChanged && nextEnabled && existing.nextRunAt
        ? existing.nextRunAt
        : normalized.nextRunAt;

    const updated = await this.store.updateJob(id, {
      ...normalized,
      nextRunAt: preservedNextRunAt,
    });
    await this.armTimer();
    this.host.notifyWorkspaceChange();
    return updated;
  }

  async deleteJob(id: string): Promise<boolean> {
    const deleted = await this.store.deleteJob(id);
    if (deleted) {
      await this.armTimer();
      this.host.notifyWorkspaceChange();
    }
    return deleted;
  }

  /** Manually execute a job right now and wait for the dispatch attempt to settle. */
  async runJobNow(id: string): Promise<{ job: CronJob; run: CronRun }> {
    const job = await this.store.requireJob(id);
    return this.executeJob(job, 'manual');
  }

  /** Check due jobs at `now()` and dispatch any eligible ones. Exposed for deterministic testing. */
  async tick(): Promise<void> {
    if (this.closed || this.ticking || this.store.isClosed()) return;
    this.ticking = true;
    try {
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      const dueJobs = await this.store.listDueJobs(nowIso);

      for (const job of dueJobs) {
        if (this.closed || this.store.isClosed()) break;
        const scheduledAt = job.nextRunAt;
        if (!scheduledAt) continue;
        const scheduledMs = Date.parse(scheduledAt);
        const lagMs = Number.isFinite(scheduledMs) ? nowMs - scheduledMs : 0;

        // Compute next schedule state before atomic claim so claim + run insert +
        // schedule advancement commit in one indivisible transaction.
        const nextEnabled = job.kind === 'once' ? false : job.enabled;
        let nextRunAt: string | null = null;
        if (nextEnabled && job.kind === 'cron') {
          try {
            nextRunAt = computeNextRunAt(
              { ...job, enabled: true },
              Math.max(nowMs, Number.isFinite(scheduledMs) ? scheduledMs : nowMs),
            );
          } catch {
            nextRunAt = null;
          }
        }

        const isMisfireSkip = lagMs > this.misfireGraceMs && job.misfirePolicy === 'skip';
        // Acquire per-job execution ownership BEFORE async claimDueOccurrence so a
        // concurrent runJobNow() cannot slip in during the DB round-trip and double-send.
        const ownedToken = isMisfireSkip ? undefined : this.tryAcquireJobSlot(job.id);
        const isInFlightSkip = !isMisfireSkip && ownedToken === undefined;
        const skipError = isMisfireSkip
          ? `Skipped missed schedule window (delayed by ${Math.round(lagMs / 1000)}s, misfirePolicy=skip)`
          : isInFlightSkip
            ? 'Skipped: previous run is still in progress'
            : null;

        let claim: Awaited<ReturnType<CronStoreLike['claimDueOccurrence']>>;
        try {
          // Omit scan-time sessionId/payload so claimDueOccurrence derives and persists
          // the authoritative snapshot from the locked latest job row inside the transaction.
          claim = await this.store.claimDueOccurrence({
            jobId: job.id,
            scheduledAt,
            nextRunAt,
            nextEnabled,
            operationId: skipError ? null : randomUUID(),
            status: skipError ? 'skipped' : 'running',
            startedAt: nowIso,
            finishedAt: skipError ? nowIso : null,
            durationMs: skipError ? 0 : null,
            error: skipError,
          });
        } catch (err) {
          if (ownedToken) this.releaseJobSlot(job.id, ownedToken);
          throw err;
        }
        if (!claim.claimed) {
          if (ownedToken) this.releaseJobSlot(job.id, ownedToken);
          continue;
        }

        if (skipError) {
          if (ownedToken) this.releaseJobSlot(job.id, ownedToken);
          this.emitRunEvent('job.skipped', claim.job, claim.run);
          this.host.notifyWorkspaceChange();
          continue;
        }

        // Consume the exact authoritative snapshot persisted inside claimDueOccurrence.
        const authoritativePayload = getCronRunPayload(claim.run) ?? snapshotJobPayload(claim.job);
        // Launch execution non-blocking so one slow runtime never stalls other scheduled jobs.
        this.launchClaimedExecution(claim.job, claim.run, authoritativePayload, ownedToken!);
      }
    } finally {
      this.ticking = false;
      await this.armTimer();
    }
  }

  private launchClaimedExecution(
    job: CronJob,
    run: CronRun,
    payload: CronRunPayloadSnapshot,
    token: symbol,
  ): void {
    const execPromise = this.executeClaimedRun(job, run, payload, token)
      .then(() => undefined)
      .catch((err) => {
        this.host.log('warn', 'pier.cron.tick_exec_error', {
          jobId: job.id,
          error: errorMessageOf(err),
        });
      })
      .finally(() => {
        this.activeExecutions.delete(execPromise);
      });
    this.activeExecutions.add(execPromise);
  }

  private emitRunEvent(
    type: 'job.succeeded' | 'job.failed' | 'job.skipped',
    job: CronJob,
    run: CronRun,
  ): void {
    try {
      this.host.emitPluginEvent({
        type,
        resourceId: job.id,
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
        ...(job.ownerId ? { ownerId: job.ownerId } : {}),
        payload: {
          jobId: job.id,
          runId: run.id,
          trigger: run.trigger,
          status: run.status,
          ...(run.requestId ? { requestId: run.requestId } : {}),
          ...(run.durationMs !== null ? { durationMs: run.durationMs } : {}),
        },
      });
      if (type !== 'job.skipped' && run.durationMs !== null) {
        const ok = type === 'job.succeeded';
        this.host.emitPluginEvent({
          type: 'job.triggered',
          resourceId: job.id,
          ...(job.ownerId && { ownerId: job.ownerId }),
          payload: { jobId: job.id, kind: job.kind, ok, durationMs: run.durationMs },
        });
      }
    } catch {
      this.host.log('warn', 'pier.cron.event_failed', { jobId: job.id, type });
    }
  }

  private async executeJob(
    job: CronJob,
    trigger: CronRunTrigger,
  ): Promise<{ job: CronJob; run: CronRun }> {
    const startMs = this.now();
    const startIso = new Date(startMs).toISOString();

    // Per-job reentrancy guard with ownership token: never overlap concurrent runs.
    const token = this.tryAcquireJobSlot(job.id);
    if (!token) {
      const error = 'Skipped: previous run is still in progress';
      const skippedRun = await this.store.insertRun({
        jobId: job.id,
        trigger,
        status: 'skipped',
        sessionId: job.sessionId,
        requestId: null,
        startedAt: startIso,
        finishedAt: startIso,
        durationMs: 0,
        error,
      });
      const updated =
        (await this.store.updateJobRuntimeState(job.id, {
          lastRunAt: startIso,
          lastStatus: 'skipped',
          lastError: error,
          updatedAt: startIso,
        })) ?? job;
      this.emitRunEvent('job.skipped', updated, skippedRun);
      this.host.notifyWorkspaceChange();
      return { job: updated, run: skippedRun };
    }

    try {
      const requestId = randomUUID();
      const payload = snapshotJobPayload(job);
      const run = await this.store.insertRun({
        jobId: job.id,
        trigger,
        status: 'running',
        sessionId: payload.targetMode === 'existing-session' ? payload.sessionId : null,
        requestId,
        payload,
        startedAt: startIso,
        finishedAt: null,
        durationMs: null,
        error: null,
      });

      await this.store.updateJobRuntimeState(job.id, {
        lastRunAt: startIso,
        lastStatus: 'running',
        lastError: null,
        updatedAt: startIso,
      });

      return await this.dispatchRun(job, run, payload, requestId, startMs);
    } finally {
      this.releaseJobSlot(job.id, token);
      if (!this.closed && !this.store.isClosed()) {
        await this.armTimer();
      }
    }
  }

  private async executeClaimedRun(
    job: CronJob,
    run: CronRun,
    payload: CronRunPayloadSnapshot,
    token: symbol,
  ): Promise<{ job: CronJob; run: CronRun }> {
    const startMs = Number.isFinite(Date.parse(run.startedAt))
      ? Date.parse(run.startedAt)
      : this.now();
    const requestId = run.requestId ?? randomUUID();

    try {
      return await this.dispatchRun(job, run, payload, requestId, startMs);
    } finally {
      this.releaseJobSlot(job.id, token);
      if (!this.closed && !this.store.isClosed()) {
        await this.armTimer();
      }
    }
  }

  private async dispatchRun(
    job: CronJob,
    run: CronRun,
    payload: CronRunPayloadSnapshot,
    requestId: string,
    startMs: number,
  ): Promise<{ job: CronJob; run: CronRun }> {
    const trigger = run.trigger;
    try {
      let resolvedSessionId: string | null = null;
      const resolvedRequestId: string = requestId;
      let turnFailed = false;

      if (payload.targetMode === 'existing-session') {
        if (!payload.sessionId) {
          throw new PierError('invalid_request', 'Job is missing target sessionId.', 400);
        }
        // Check live catalog state to surface crisp diagnostics for offline/busy sessions.
        const catalog = await this.host.listSessions();
        const live = catalog.sessions.find((s) => s.id === payload.sessionId);
        if (live?.device && !live.device.online) {
          throw new PierError(
            'device_offline',
            `Target device "${live.device.name}" is currently offline.`,
            503,
          );
        }
        if (
          live?.activity?.state === 'running' ||
          live?.activity?.state === 'waiting-approval' ||
          live?.activity?.state === 'waiting-input'
        ) {
          throw new PierError(
            'session_busy',
            `Target session is currently busy (${live.activity.state}).`,
            409,
          );
        }

        const receipt = await this.host.sendSystemMessage(
          payload.sessionId,
          payload.prompt,
          requestId,
        );
        resolvedSessionId = receipt.sessionId ?? payload.sessionId;
        turnFailed = receipt.turnStatus === 'failed';
      } else {
        if (!payload.agent || !payload.cwd) {
          throw new PierError(
            'invalid_request',
            'Job with targetMode "new-session" requires agent and cwd.',
            400,
          );
        }
        const safePermissionMode = await this.validatePermissionMode(
          payload.agent,
          payload.deviceId,
          payload.permissionMode,
        );
        const receipt = await this.host.createSession({
          ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
          agent: payload.agent,
          cwd: payload.cwd,
          text: payload.prompt,
          requestId,
          ...(safePermissionMode ? { settings: { permissionMode: safePermissionMode } } : {}),
        });
        resolvedSessionId = receipt.sessionId ?? null;
        turnFailed = receipt.turnStatus === 'failed';
      }

      if (turnFailed) {
        throw new PierError(
          'runtime_turn_failed',
          'Prompt delivered, but target runtime reported a failed turn.',
          502,
        );
      }

      const finishMs = this.now();
      const finishIso = new Date(finishMs).toISOString();
      const durationMs = Math.max(0, finishMs - startMs);

      if (this.store.isClosed()) {
        return {
          job,
          run: {
            ...run,
            status: 'succeeded',
            sessionId: resolvedSessionId,
            requestId: resolvedRequestId,
            finishedAt: finishIso,
            durationMs,
          },
        };
      }

      const settlement = await this.store.settleRunningRun({
        runId: run.id,
        status: 'succeeded',
        sessionId: resolvedSessionId,
        requestId: resolvedRequestId,
        finishedAt: finishIso,
        durationMs,
        error: null,
        incrementRunCount: true,
      });
      const finishedRun = settlement.run ?? run;
      const updatedJob = settlement.job ?? job;
      if (settlement.settled) {
        this.emitRunEvent('job.succeeded', updatedJob, finishedRun);
        this.host.notifyWorkspaceChange();
      }
      return { job: updatedJob, run: finishedRun };
    } catch (err) {
      const finishMs = this.now();
      const finishIso = new Date(finishMs).toISOString();
      const durationMs = Math.max(0, finishMs - startMs);
      const errorMsg = errorMessageOf(err);

      this.host.log('warn', 'pier.cron.run_failed', {
        jobId: job.id,
        runId: run.id,
        trigger,
        code: errorCodeOf(err),
      });

      if (this.store.isClosed()) {
        return {
          job,
          run: {
            ...run,
            status: 'failed',
            finishedAt: finishIso,
            durationMs,
            error: errorMsg,
          },
        };
      }

      const settlement = await this.store.settleRunningRun({
        runId: run.id,
        status: 'failed',
        finishedAt: finishIso,
        durationMs,
        error: errorMsg,
        incrementRunCount: true,
      });
      const failedRun = settlement.run ?? run;
      const updatedJob = settlement.job ?? job;
      if (settlement.settled) {
        this.emitRunEvent('job.failed', updatedJob, failedRun);
        this.host.notifyWorkspaceChange();
      }
      return { job: updatedJob, run: failedRun };
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.activeExecutions.size > 0) {
      await Promise.allSettled([...this.activeExecutions]);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    if (this.activeExecutions.size > 0) {
      await Promise.allSettled([...this.activeExecutions]);
    }
    await this.store.close();
  }
}
