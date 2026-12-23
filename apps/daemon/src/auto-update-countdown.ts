import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  AUTO_UPDATE_DEFAULT_SNOOZE_MIN,
  AUTO_UPDATE_MAX_SNOOZE_MIN,
  AUTO_UPDATE_MIN_SNOOZE_MIN,
  AUTO_UPDATE_WRITE_DRAIN_MAX_MS,
  appendSkippedVersions,
  hasInProgressUpgrade,
  readAutoUpdateState,
  updateAutoUpdateRuntimeState,
  type AutoUpdateEligibility,
  type AutoUpdateState,
} from './auto-update-config.ts';
import { isSafeAutoUpdateVersion } from './auto-update-checker.ts';
import {
  hasPendingCliUpdate,
  isBackedOff,
  resolveExecutablePlan,
  type AutoUpdateApplyPlan,
  type AutoUpdateLogger,
} from './auto-update-idle.ts';
import type { RestartClaim } from './workspace-restart.ts';

export const AUTO_UPDATE_WRITE_DRAIN_POLL_MS = 100;

export const autoUpdateDeferInputSchema = z
  .strictObject({
    minutes: z
      .number()
      .int()
      .min(AUTO_UPDATE_MIN_SNOOZE_MIN)
      .max(AUTO_UPDATE_MAX_SNOOZE_MIN)
      .optional(),
    skipVersion: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.skipVersion === true && value.minutes !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: '不能同时传入 skipVersion 和 minutes。',
      });
    }
  });
export type AutoUpdateDeferInput = z.infer<typeof autoUpdateDeferInputSchema>;

export function isSnoozed(state: AutoUpdateState, nowMs: number): boolean {
  if (!state.snoozedUntil) return false;
  const ts = Date.parse(state.snoozedUntil);
  return Number.isFinite(ts) && ts > nowMs;
}

export function remainingSnoozeMs(state: AutoUpdateState, nowMs: number): number {
  if (!state.snoozedUntil) return 0;
  const ts = Date.parse(state.snoozedUntil);
  return Number.isFinite(ts) ? Math.max(0, ts - nowMs) : 0;
}

export function remainingCountdownMs(state: AutoUpdateState, nowMs: number): number | null {
  if (!state.scheduledApplyAt) return null;
  const ts = Date.parse(state.scheduledApplyAt);
  if (!Number.isFinite(ts)) return null;
  return ts - nowMs;
}

/**
 * Resolves the startup delay for a persisted `scheduled` countdown:
 * - Future deadline: preserves exact `scheduledApplyAt` with zero drift.
 * - Expired deadline (host sleep / daemon restart): re-arms a fresh full `countdownSec`
 *   window so the user always sees the notice banner and can snooze/skip.
 */
export function resolveStartupCountdownDelayMs(
  stateDir: string,
  state: AutoUpdateState,
  nowMs: number,
): number | null {
  if (state.mode !== 'countdown' || state.phase !== 'scheduled' || !state.scheduledApplyAt) {
    return null;
  }
  const remaining = remainingCountdownMs(state, nowMs);
  if (remaining === null) return null;
  if (remaining > 0) return remaining;

  const freshApplyAt = new Date(nowMs + state.countdownSec * 1000).toISOString();
  const reset = updateAutoUpdateRuntimeState(stateDir, (latest) => {
    if (
      !latest.enabled ||
      latest.mode !== 'countdown' ||
      isSnoozed(latest, nowMs) ||
      isBackedOff(latest, nowMs)
    ) {
      return {
        ...latest,
        scheduledApplyAt: null,
        phase: latest.phase === 'scheduled' ? 'update_available' : latest.phase,
      };
    }
    return {
      ...latest,
      phase: 'scheduled',
      scheduledApplyAt: freshApplyAt,
    };
  });
  return reset.phase === 'scheduled' && reset.scheduledApplyAt ? state.countdownSec * 1000 : null;
}

function hasAnyPendingUpdate(state: AutoUpdateState, currentVersion: string): boolean {
  const effectivePending = state.includeExtensions ? state.pendingExtensions : [];
  return hasPendingCliUpdate(state, currentVersion) || effectivePending.length > 0;
}

/**
 * Persists a user snooze or version-skip decision directly to `auto-update.json`.
 * Shared by online `scheduler.deferUpdate` and offline `pier auto-update defer`.
 */
export function deferAutoUpdateState(
  stateDir: string,
  currentVersion: string,
  input: AutoUpdateDeferInput = {},
  nowMs = Date.now(),
): AutoUpdateState {
  const parsed = autoUpdateDeferInputSchema.parse(input);
  return updateAutoUpdateRuntimeState(stateDir, (latest) => {
    if (parsed.skipVersion === true) {
      const effectivePending = latest.includeExtensions ? latest.pendingExtensions : [];
      const hasCli = hasPendingCliUpdate(latest, currentVersion);
      const additions: string[] = [];
      if (hasCli && latest.lastKnownLatest && latest.lastKnownLatest !== currentVersion) {
        additions.push(latest.lastKnownLatest);
      } else {
        for (const ext of effectivePending) {
          additions.push(`${ext.packageName}@${ext.latestVersion}`);
        }
      }
      const skippedVersions = appendSkippedVersions(latest.skippedVersions, additions);
      const nextLastKnownLatest =
        latest.lastKnownLatest && skippedVersions.includes(latest.lastKnownLatest)
          ? null
          : latest.lastKnownLatest;
      const nextPendingExtensions = latest.pendingExtensions.filter(
        (ext) => !skippedVersions.includes(`${ext.packageName}@${ext.latestVersion}`),
      );
      const effectiveNextPending = latest.includeExtensions ? nextPendingExtensions : [];
      const cliStillPending = isSafeAutoUpdateVersion(
        currentVersion,
        nextLastKnownLatest,
        skippedVersions,
        '@ai-pier/cli',
      );
      const hasRemaining = cliStillPending || effectiveNextPending.length > 0;
      return {
        ...latest,
        skippedVersions,
        lastKnownLatest: nextLastKnownLatest,
        pendingExtensions: nextPendingExtensions,
        scheduledApplyAt: null,
        snoozedUntil: null,
        phase: hasRemaining ? 'update_available' : 'idle',
      };
    }

    const minutes = parsed.minutes ?? AUTO_UPDATE_DEFAULT_SNOOZE_MIN;
    const snoozedUntil = new Date(nowMs + minutes * 60_000).toISOString();
    const hasPending = hasAnyPendingUpdate(latest, currentVersion);
    return {
      ...latest,
      scheduledApplyAt: null,
      snoozedUntil,
      phase: hasPending ? 'update_available' : 'idle',
    };
  });
}

/**
 * Briefly waits for transient in-flight HTTP write requests to finish flushing
 * before handing off to the upgrade executor, without ever blocking on long-lived
 * sessions, SSE streams, or WebSocket connections.
 */
export async function drainActiveHttpWrites(options: {
  hasActiveWrites?: () => boolean;
  maxWaitMs?: number;
  pollMs?: number;
  isAborted: () => boolean;
}): Promise<boolean> {
  if (!options.hasActiveWrites) return !options.isAborted();
  const maxWaitMs = options.maxWaitMs ?? AUTO_UPDATE_WRITE_DRAIN_MAX_MS;
  const pollMs = Math.max(5, options.pollMs ?? AUTO_UPDATE_WRITE_DRAIN_POLL_MS);
  const deadline = Date.now() + maxWaitMs;
  while (options.hasActiveWrites()) {
    if (options.isAborted()) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(pollMs, remaining));
  }
  return !options.isAborted();
}

export interface CountdownCycleContext {
  stateDir: string;
  currentVersion: string;
  state: AutoUpdateState;
  entryScript: string;
  now: () => number;
  busyRetryMs: number;
  writeDrainMaxMs: number;
  writeDrainPollMs: number;
  nextIntervalMs: (intervalMin: number) => number;
  scheduleNext: (delayMs: number) => void;
  evaluateEligibility: () => Promise<AutoUpdateEligibility>;
  claimRestart?: () => Promise<RestartClaim>;
  releaseRestartClaim?: () => void;
  runClaimedTrigger?: (trigger: () => Promise<void>) => Promise<void>;
  hasActiveWrites?: () => boolean;
  isClosedOrDraining: () => boolean;
  getGeneration: () => number;
  triggerUpgradeAndRecord: (plan: AutoUpdateApplyPlan) => Promise<void>;
  log?: AutoUpdateLogger;
}

export async function runCountdownCycle(ctx: CountdownCycleContext): Promise<void> {
  const currentNow = ctx.now();
  if (isSnoozed(ctx.state, currentNow)) {
    if (
      ctx.state.phase === 'scheduled' ||
      ctx.state.phase === 'deferred_busy' ||
      ctx.state.scheduledApplyAt !== null
    ) {
      updateAutoUpdateRuntimeState(ctx.stateDir, (latest) => ({
        ...latest,
        scheduledApplyAt: null,
        phase: hasAnyPendingUpdate(latest, ctx.currentVersion) ? 'update_available' : 'idle',
      }));
    }
    ctx.scheduleNext(
      Math.min(
        remainingSnoozeMs(ctx.state, currentNow),
        ctx.nextIntervalMs(ctx.state.checkIntervalMin),
      ),
    );
    return;
  }

  const remaining = remainingCountdownMs(ctx.state, currentNow);
  if (remaining === null) {
    const applyAt = new Date(currentNow + ctx.state.countdownSec * 1000).toISOString();
    const scheduled = updateAutoUpdateRuntimeState(ctx.stateDir, (latest) => {
      if (!latest.enabled || latest.mode !== 'countdown' || isSnoozed(latest, currentNow)) {
        return {
          ...latest,
          scheduledApplyAt: null,
          phase: hasAnyPendingUpdate(latest, ctx.currentVersion) ? 'update_available' : 'idle',
        };
      }
      return {
        ...latest,
        phase: 'scheduled',
        scheduledApplyAt: applyAt,
      };
    });
    if (
      scheduled.enabled &&
      scheduled.mode === 'countdown' &&
      scheduled.phase === 'scheduled' &&
      scheduled.scheduledApplyAt
    ) {
      ctx.log?.info?.(
        {
          scheduledApplyAt: scheduled.scheduledApplyAt,
          countdownSec: scheduled.countdownSec,
          targetVersion: scheduled.lastKnownLatest ?? ctx.currentVersion,
        },
        'pier.auto_update.countdown_scheduled',
      );
      ctx.scheduleNext(Math.max(10, Date.parse(scheduled.scheduledApplyAt) - ctx.now()));
    }
    return;
  }

  if (remaining > 0) {
    if (ctx.state.phase !== 'scheduled') {
      updateAutoUpdateRuntimeState(ctx.stateDir, (latest) => ({
        ...latest,
        phase: 'scheduled',
      }));
    }
    ctx.scheduleNext(remaining);
    return;
  }

  // P0-1: Guard against laptop sleep / long suspension where a scheduled deadline became
  // stale by more than one full countdown window: re-arm a fresh countdown instead of
  // surprising the user with an unannounced immediate restart on wake.
  const overdueMs = -remaining;
  const maxOverdueGraceMs = Math.max(15_000, ctx.state.countdownSec * 1000);
  if (overdueMs > maxOverdueGraceMs) {
    const freshApplyAt = new Date(currentNow + ctx.state.countdownSec * 1000).toISOString();
    updateAutoUpdateRuntimeState(ctx.stateDir, (latest) => ({
      ...latest,
      phase: 'scheduled',
      scheduledApplyAt: freshApplyAt,
    }));
    ctx.scheduleNext(ctx.state.countdownSec * 1000);
    return;
  }

  // Countdown expired: atomic pre-handoff gate.
  const capturedGeneration = ctx.getGeneration();
  const capturedScheduledApplyAt = ctx.state.scheduledApplyAt;
  const latestEligibility = await ctx.evaluateEligibility();
  if (!latestEligibility.eligible || !latestEligibility.entryScript) return;
  if (hasInProgressUpgrade(ctx.stateDir)) return;

  const verifyStillValid = (): AutoUpdateApplyPlan | null => {
    if (ctx.isClosedOrDraining() || ctx.getGeneration() !== capturedGeneration) return null;
    const latestState = readAutoUpdateState(ctx.stateDir);
    const ts = ctx.now();
    if (
      !latestState.enabled ||
      latestState.mode !== 'countdown' ||
      isSnoozed(latestState, ts) ||
      isBackedOff(latestState, ts) ||
      latestState.scheduledApplyAt !== capturedScheduledApplyAt
    ) {
      return null;
    }
    return resolveExecutablePlan(latestState, ctx.currentVersion, latestEligibility.entryScript!);
  };

  if (!verifyStillValid()) return;

  if (ctx.claimRestart) {
    const claim = await ctx.claimRestart();
    if (!claim.ok) {
      ctx.log?.info?.({ code: claim.code }, 'pier.auto_update.deferred_restart_busy');
      ctx.scheduleNext(ctx.busyRetryMs);
      return;
    }
  }

  if (!verifyStillValid()) {
    ctx.releaseRestartClaim?.();
    return;
  }

  const drainedOk = await drainActiveHttpWrites({
    hasActiveWrites: ctx.hasActiveWrites,
    maxWaitMs: ctx.writeDrainMaxMs,
    pollMs: ctx.writeDrainPollMs,
    isAborted: () => ctx.isClosedOrDraining() || ctx.getGeneration() !== capturedGeneration,
  });
  if (!drainedOk) {
    ctx.releaseRestartClaim?.();
    return;
  }

  const finalPlan = verifyStillValid();
  if (!finalPlan) {
    ctx.releaseRestartClaim?.();
    return;
  }

  ctx.log?.info?.(
    {
      mode: 'countdown',
      targetVersion: finalPlan.targetVersion ?? ctx.currentVersion,
      extensionCount: finalPlan.pendingExtensions.length,
    },
    'pier.auto_update.applying',
  );
  const execute = () => ctx.triggerUpgradeAndRecord(finalPlan);
  try {
    await (ctx.runClaimedTrigger ? ctx.runClaimedTrigger(execute) : execute());
  } catch {
    if (!ctx.runClaimedTrigger) ctx.releaseRestartClaim?.();
    ctx.scheduleNext(ctx.nextIntervalMs(readAutoUpdateState(ctx.stateDir).checkIntervalMin));
  }
}

export async function runManualCountdownApply(ctx: {
  stateDir: string;
  currentVersion: string;
  entryScript: string;
  now: () => number;
  writeDrainMaxMs: number;
  writeDrainPollMs: number;
  hasActiveWrites?: () => boolean;
  isClosedOrDraining: () => boolean;
  getGeneration: () => number;
  cancelCountdown: () => number;
  abort: () => void;
  triggerUpgradeAndRecord: (plan: AutoUpdateApplyPlan) => Promise<void>;
}): Promise<void> {
  const capturedGeneration = ctx.cancelCountdown();
  updateAutoUpdateRuntimeState(ctx.stateDir, (latest) => ({
    ...latest,
    scheduledApplyAt: null,
    snoozedUntil: null,
  }));
  const isAborted = () => ctx.isClosedOrDraining() || ctx.getGeneration() !== capturedGeneration;
  const drainedOk = await drainActiveHttpWrites({
    hasActiveWrites: ctx.hasActiveWrites,
    maxWaitMs: ctx.writeDrainMaxMs,
    pollMs: ctx.writeDrainPollMs,
    isAborted,
  });
  if (!drainedOk || isAborted()) {
    ctx.abort();
    return;
  }
  const latestState = readAutoUpdateState(ctx.stateDir);
  if (latestState.mode !== 'countdown' || isSnoozed(latestState, ctx.now())) {
    ctx.abort();
    return;
  }
  const refreshedPlan = resolveExecutablePlan(latestState, ctx.currentVersion, ctx.entryScript);
  if (!refreshedPlan) {
    ctx.abort();
    return;
  }
  try {
    await ctx.triggerUpgradeAndRecord(refreshedPlan);
  } catch (error) {
    ctx.abort();
    throw error;
  }
}
