import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { dispatchCronRun, emitCronRunEvent, type CronRunDispatcherDeps } from './dispatcher.ts';
import type {
  CreateCronJobInput,
  CronJob,
  CronMisfirePolicy,
  CronPluginOptions,
  CronRun,
  CronRunPayloadSnapshot,
  UpdateCronJobInput,
} from './model.ts';
import { recoverRunningCronRuns } from './recovery.ts';
import {
  formatOnceRetryWindowExpiredError,
  isOnceRetryWindowExpired,
  resolveOnceBusyRetryPolicy,
  type OnceBusyRetryPolicy,
} from './retry-policy.ts';
import { computeNextRunAt } from './schedule.ts';
import { cronErrorMessageOf, normalizeCronJobSpec } from './spec-normalizer.ts';
import { getCronRunPayload, type CronStoreLike } from './store-types.ts';

const DEFAULT_MISFIRE_GRACE_MS = 60_000;
const DEFAULT_MAX_TIMER_SLICE_MS = 3_600_000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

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
  private readonly onceBusyRetryPolicy: OnceBusyRetryPolicy;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recovering = false;
  private recoveryRequested = false;
  private timerGeneration = 0;
  private scheduledForMs: number | null = null;
  private started = false;
  private closed = false;
  private ticking = false;
  private readonly inFlightJobs = new Map<string, symbol>();
  private readonly activeExecutions = new Set<Promise<unknown>>();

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
    this.onceBusyRetryPolicy = resolveOnceBusyRetryPolicy(options);
  }

  async start(): Promise<void> {
    if (this.closed || this.started) return;
    this.started = true;
    await this.recover();
  }

  private async recover(): Promise<void> {
    this.recovering = true;
    this.recoveryRequested = false;
    let nextCheckMs: number | null = null;
    try {
      nextCheckMs = await this.scanRunningRuns();
    } finally {
      this.recovering = false;
      if (this.recoveryRequested) this.armRecovery(0);
      else if (nextCheckMs !== null) this.armRecovery(nextCheckMs);
    }
    await this.armTimer();
  }

  private async scanRunningRuns(): Promise<number | null> {
    const { reconciledCount, nextCheckMs } = await recoverRunningCronRuns({
      store: this.store,
      host: this.host,
      now: this.now,
      misfireGraceMs: this.misfireGraceMs,
      onceBusyRetryPolicy: this.onceBusyRetryPolicy,
      isExecuting: (jobId) => this.inFlightJobs.has(jobId),
      onResume: ({ job, run, payload }) => {
        if (this.closed || this.store.isClosed()) return false;
        const token = this.tryAcquireJobSlot(job.id);
        if (!token) return false;
        this.launchClaimedExecution(job, run, payload, token);
        return true;
      },
    });
    if (reconciledCount > 0) {
      this.host.log('warn', 'pier.cron.recovered_stale_runs', { count: reconciledCount });
    }
    return nextCheckMs;
  }

  // Coalesce local lease losses, including those that occur after a scan took its snapshot.
  private requestRecovery(): void {
    if (this.recoveryRequested) return;
    this.recoveryRequested = true;
    if (!this.recovering) this.armRecovery(0);
  }

  private armRecovery(delayMs: number): void {
    if (!this.started || this.closed || this.store.isClosed()) return;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = setTimeout(
      () => {
        this.recoveryTimer = undefined;
        const recovery = this.recover()
          .catch(() => this.host.log('warn', 'pier.cron.recovery_failed', {}))
          .finally(() => this.activeExecutions.delete(recovery));
        this.activeExecutions.add(recovery);
      },
      Math.max(100, delayMs),
    );
    this.recoveryTimer.unref();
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
    // A pending database read may complete after a newer armTimer() call.
    const generation = ++this.timerGeneration;
    this.clearTimer();
    if (this.closed || !this.started || this.store.isClosed()) return Promise.resolve();
    const apply = (earliest: CronJob | undefined) => {
      if (this.closed || !this.started || this.store.isClosed()) return;
      if (generation !== this.timerGeneration || !earliest?.nextRunAt) return;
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

  async createJob(input: CreateCronJobInput, ownerId: string | null = null): Promise<CronJob> {
    const { spec: normalized } = await normalizeCronJobSpec(
      {
        host: this.host,
        now: this.now,
        allowElevatedPermissionModes: this.allowElevatedPermissionModes,
      },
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

    const { spec: normalized, scheduleChanged } = await normalizeCronJobSpec(
      {
        host: this.host,
        now: this.now,
        allowElevatedPermissionModes: this.allowElevatedPermissionModes,
      },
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
      existing,
    );

    // Omit unchanged schedule columns from SQL. A concurrent claim, settlement or
    // reschedule may have changed them since requireJob(), including to NULL.
    const { enabled, kind, cron, runAt, timezone, nextRunAt, ...fields } = normalized;
    const updated = await this.store.updateJob(id, {
      ...fields,
      ...(scheduleChanged
        ? { enabled, kind, cron, runAt, timezone, nextRunAt, retryCount: 0 }
        : timezone !== existing.timezone
          ? { timezone }
          : {}),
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
    if (this.closed) throw new PierError('cron_store_closed', 'Cron engine is closed.', 500);
    const execution = this.executeManualRun(id);
    this.activeExecutions.add(execution);
    try {
      return await execution;
    } finally {
      this.activeExecutions.delete(execution);
    }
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

        const isOnceRetry = job.kind === 'once' && job.retryCount > 0;
        if (
          isOnceRetry &&
          isOnceRetryWindowExpired(job, nowMs, this.onceBusyRetryPolicy, scheduledAt)
        ) {
          const expiredError = formatOnceRetryWindowExpiredError(job.retryCount);
          const expiredClaim = await this.store.claimDueOccurrence({
            jobId: job.id,
            scheduledAt,
            nextRunAt: null,
            nextEnabled: false,
            operationId: null,
            status: 'failed',
            incrementRunCount: true,
            startedAt: nowIso,
            finishedAt: nowIso,
            durationMs: 0,
            error: expiredError,
          });
          if (expiredClaim.claimed) {
            emitCronRunEvent(this.host, 'job.failed', expiredClaim.job, expiredClaim.run);
            this.host.notifyWorkspaceChange();
          }
          continue;
        }

        const isMisfireSkip =
          !isOnceRetry && lagMs > this.misfireGraceMs && job.misfirePolicy === 'skip';
        // Acquire per-job execution ownership BEFORE async claimDueOccurrence so a
        // concurrent runJobNow() cannot slip in during the DB round-trip and double-send.
        const ownedToken = isMisfireSkip ? undefined : this.tryAcquireJobSlot(job.id);
        const isInFlightSkip = !isMisfireSkip && ownedToken === undefined;
        // If a manual run is actively in flight for an already-retrying one-shot job,
        // leave the retry schedule intact rather than disabling the job prematurely.
        if (isOnceRetry && isInFlightSkip) {
          continue;
        }

        const skipError = isMisfireSkip
          ? `Skipped missed schedule window (delayed by ${Math.round(lagMs / 1000)}s, misfirePolicy=skip)`
          : isInFlightSkip
            ? 'Skipped: previous run is still in progress'
            : null;

        // Compute next schedule state before atomic claim so claim + run insert +
        // schedule advancement commit in one indivisible transaction.
        // Active one-shot runs stay enabled=true with nextRunAt=null until atomic settlement
        // either schedules a bounded busy retry or disables the job on terminal completion.
        const nextEnabled = job.kind === 'once' ? !skipError : job.enabled;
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

        if (claim.run.status !== 'running') {
          if (ownedToken) this.releaseJobSlot(job.id, ownedToken);
          if (claim.run.status === 'skipped') {
            emitCronRunEvent(this.host, 'job.skipped', claim.job, claim.run);
          } else if (claim.run.status === 'failed') {
            emitCronRunEvent(this.host, 'job.failed', claim.job, claim.run);
          }
          this.host.notifyWorkspaceChange();
          continue;
        }

        // Consume the exact authoritative snapshot persisted inside claimDueOccurrence.
        const authoritativePayload = getCronRunPayload(claim.run);
        if (!authoritativePayload) {
          if (ownedToken) this.releaseJobSlot(job.id, ownedToken);
          throw new Error('Missing scheduled claim payload');
        }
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
          error: cronErrorMessageOf(err),
        });
      })
      .finally(() => {
        this.activeExecutions.delete(execPromise);
      });
    this.activeExecutions.add(execPromise);
  }

  private async withJobSlot(
    jobId: string,
    token: symbol | undefined,
    execute: (deps: CronRunDispatcherDeps) => Promise<{ job: CronJob; run: CronRun }>,
  ): Promise<{ job: CronJob; run: CronRun }> {
    let leaseLost = false;
    try {
      return await execute({
        store: this.store,
        host: this.host,
        now: this.now,
        allowElevatedPermissionModes: this.allowElevatedPermissionModes,
        onceBusyRetryPolicy: this.onceBusyRetryPolicy,
        onLeaseLost: () => {
          leaseLost = true;
        },
      });
    } finally {
      if (token) this.releaseJobSlot(jobId, token);
      if (leaseLost) this.requestRecovery();
      await this.armTimer();
    }
  }

  private async executeManualRun(jobId: string): Promise<{ job: CronJob; run: CronRun }> {
    const startMs = this.now();
    const startIso = new Date(startMs).toISOString();

    // Per-process reentrancy guard before DB claim so a same-process tick() that
    // acquired the slot prior to its async DB round-trip cannot overlap with manual run.
    const token = this.tryAcquireJobSlot(jobId);
    return this.withJobSlot(jobId, token, async (deps) => {
      const requestId = randomUUID();
      const claim = await this.store.claimManualRun({
        jobId,
        localOverlap: !token,
        operationId: requestId,
        startedAt: startIso,
      });
      if (!claim.claimed) {
        if (claim.reason === 'not_found') {
          throw new PierError('cron_job_not_found', `Cron job "${jobId}" was not found.`, 404);
        }
        emitCronRunEvent(this.host, 'job.skipped', claim.job, claim.run);
        this.host.notifyWorkspaceChange();
        return { job: claim.job, run: claim.run };
      }

      const payload = getCronRunPayload(claim.run);
      if (!payload) throw new Error('Missing manual claim payload');
      return dispatchCronRun(deps, {
        job: claim.job,
        run: claim.run,
        payload,
        requestId,
        startMs,
      });
    });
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

    return this.withJobSlot(job.id, token, (deps) =>
      dispatchCronRun(deps, { job, run, payload, requestId, startMs }),
    );
  }

  async waitForIdle(): Promise<void> {
    while (this.activeExecutions.size > 0) {
      await Promise.allSettled([...this.activeExecutions]);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.recoveryTimer);
    this.clearTimer();
    if (this.activeExecutions.size > 0) {
      await Promise.allSettled([...this.activeExecutions]);
    }
    await this.store.close();
  }
}
