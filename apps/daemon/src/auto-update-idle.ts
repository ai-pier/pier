import { hasWaiting, type Activity, type Session } from '@ai-pier/core';
import {
  AUTO_UPDATE_FAILURE_BACKOFF_MS,
  appendSkippedVersions,
  hasInProgressUpgrade,
  isTransientUpgradeFailure,
  readAutoUpdateState,
  updateAutoUpdateRuntimeState,
  type AutoUpdateConfigPatch,
  type AutoUpdateEligibility,
  type AutoUpdateState,
  type PendingExtensionUpdate,
} from './auto-update-config.ts';
import type { AutoUpdateDeferInput } from './auto-update-countdown.ts';
import {
  dedupeErrorMessages,
  isSafeAutoUpdateVersion,
  type checkForUpdates,
  type CheckUpdatesResult,
  type FetchLike,
} from './auto-update-checker.ts';
import type { UpgradeState } from './upgrade-state.ts';
import type { RestartClaim, SelfRestartEvidence } from './workspace-restart.ts';

export interface IdleCheckDeps {
  listLocalSessions: () => Promise<readonly Session[] | undefined>;
  hasActiveInteractions?: () => boolean;
}

export interface IdleCheckResult {
  idle: boolean;
  reason?: 'sessions_unavailable' | 'session_running' | 'session_waiting' | 'active_interactions';
  runningCount: number;
  waitingCount: number;
}

export interface AutoUpdateApplyPlan {
  entryScript: string;
  targetVersion?: string;
  pendingExtensions: readonly PendingExtensionUpdate[];
}

export interface AutoUpdateStatusSnapshot extends AutoUpdateState {
  currentVersion: string;
  eligible: boolean;
  ineligibleReason: AutoUpdateEligibility['ineligibleReason'];
  ineligibleMessage: string | null;
  canSelfRestart: boolean;
  hasUpdate: boolean;
  expectedReturnSec: number;
}

export interface AutoUpdateApplyResult {
  applied: boolean;
  reason?: 'up_to_date' | 'backed_off' | 'daemon_busy';
  busyReason?: IdleCheckResult['reason'];
  pausedUntil?: string | null;
  expectedReturnSec: number;
  targetVersion: string | null;
  pendingExtensions: PendingExtensionUpdate[];
  trigger?: () => Promise<void>;
  status: AutoUpdateStatusSnapshot;
}

export interface AutoUpdateLogger {
  info?(fields: Record<string, unknown>, message: string): void;
  warn?(fields: Record<string, unknown>, message: string): void;
  error?(fields: Record<string, unknown>, message: string): void;
}

export interface AutoUpdateSchedulerDeps {
  stateDir: string;
  currentVersion: string;
  env?: NodeJS.ProcessEnv;
  entryScript?: string;
  cliRegistry?: string;
  npmrcPath?: string;
  listLocalSessions: () => Promise<readonly Session[] | undefined>;
  hasActiveInteractions?: () => boolean;
  /** Transient in-flight HTTP write check used in countdown mode (excludes sessions & WS). */
  hasActiveWrites?: () => boolean;
  isDraining?: () => boolean;
  triggerUpgrade: (plan: AutoUpdateApplyPlan) => Promise<void>;
  claimRestart?: () => Promise<RestartClaim>;
  releaseRestartClaim?: () => void;
  runClaimedTrigger?: (trigger: () => Promise<void>) => Promise<void>;
  getSelfRestart?: () => SelfRestartEvidence;
  isControlLockHeld?: () => Promise<boolean>;
  fetchImpl?: FetchLike;
  checkUpdatesImpl?: typeof checkForUpdates;
  now?: () => number;
  random?: () => number;
  busyRetryMs?: number;
  writeDrainMaxMs?: number;
  writeDrainPollMs?: number;
  initialDelayMs?: number;
  postRestartReconcileDelayMs?: number;
  log?: AutoUpdateLogger;
}

export interface AutoUpdateScheduler {
  start(): void;
  close(): void;
  notifyActivity(): void;
  notifyMaintenancePhase(phase: UpgradeState['phase'] | null): void;
  isUpdatingForRestart(): boolean;
  isRestartFreezeActive(): boolean;
  getStatus(): Promise<AutoUpdateStatusSnapshot>;
  updateConfig(patch: AutoUpdateConfigPatch): Promise<AutoUpdateStatusSnapshot>;
  deferUpdate(input?: AutoUpdateDeferInput): Promise<AutoUpdateStatusSnapshot>;
  checkNow(): Promise<AutoUpdateStatusSnapshot>;
  prepareApply(options?: {
    force?: boolean;
    onAborted?: () => void;
  }): Promise<AutoUpdateApplyResult>;
  runCycleNow(): Promise<void>;
}

export function resolveExecutablePlan(
  state: AutoUpdateState,
  currentVersion: string,
  entryScript: string,
): AutoUpdateApplyPlan | null {
  const pendingExtensions = state.includeExtensions ? state.pendingExtensions : [];
  const targetVersion = hasPendingCliUpdate(state, currentVersion)
    ? (state.lastKnownLatest ?? undefined)
    : undefined;
  if (!targetVersion && pendingExtensions.length === 0) return null;
  return {
    entryScript,
    ...(targetVersion ? { targetVersion } : {}),
    pendingExtensions,
  };
}

export function computeJitteredIntervalMs(intervalMin: number, random: () => number): number {
  return Math.max(1000, Math.round(intervalMin * 60_000 * (0.9 + random() * 0.2)));
}

export function buildSkippedAdditionsForFailure(
  plan: AutoUpdateApplyPlan,
  currentVersion: string,
  shouldBlacklist: boolean,
): string[] {
  if (!shouldBlacklist) return [];
  if (plan.targetVersion && plan.targetVersion !== currentVersion) {
    return [plan.targetVersion];
  }
  return plan.pendingExtensions.map((ext) => `${ext.packageName}@${ext.latestVersion}`);
}

export function persistCheckOutcome(stateDir: string, result: CheckUpdatesResult): AutoUpdateState {
  const uniqueErrors = dedupeErrorMessages(result.errors);
  const partialError = uniqueErrors.length > 0 ? uniqueErrors.join('; ').slice(0, 512) : null;
  return updateAutoUpdateRuntimeState(stateDir, (latest) => {
    const filteredExtensions = latest.includeExtensions ? result.pendingExtensions : [];
    const hasEffectiveUpdate = result.cliUpdateAvailable || filteredExtensions.length > 0;
    const keepScheduled =
      hasEffectiveUpdate &&
      latest.enabled &&
      latest.mode === 'countdown' &&
      latest.phase === 'scheduled' &&
      Boolean(latest.scheduledApplyAt);
    const nextPhase = hasEffectiveUpdate
      ? keepScheduled
        ? 'scheduled'
        : latest.phase === 'deferred_busy' && latest.enabled && latest.mode === 'idle'
          ? 'deferred_busy'
          : 'update_available'
      : partialError && !result.cliLatest && filteredExtensions.length === 0
        ? 'failed'
        : 'idle';
    return {
      ...latest,
      lastCheckedAt: result.checkedAt,
      lastKnownLatest: result.cliLatest,
      pendingExtensions: filteredExtensions,
      scheduledApplyAt: keepScheduled ? latest.scheduledApplyAt : null,
      phase: nextPhase,
      lastError: partialError,
    };
  });
}

export function persistApplyFailure(
  stateDir: string,
  plan: AutoUpdateApplyPlan,
  currentVersion: string,
  message: string,
  nowMs: number,
): AutoUpdateState {
  const shouldBlacklist = !isTransientUpgradeFailure(message);
  return updateAutoUpdateRuntimeState(stateDir, (latest) => {
    const additions = buildSkippedAdditionsForFailure(plan, currentVersion, shouldBlacklist);
    const skippedVersions = appendSkippedVersions(latest.skippedVersions, additions);
    return {
      ...latest,
      phase: 'failed',
      scheduledApplyAt: null,
      lastError: message,
      pausedUntil: new Date(nowMs + AUTO_UPDATE_FAILURE_BACKOFF_MS).toISOString(),
      skippedVersions,
      lastKnownLatest:
        plan.targetVersion && skippedVersions.includes(plan.targetVersion)
          ? null
          : latest.lastKnownLatest,
    };
  });
}

export function buildStatusSnapshot(
  state: AutoUpdateState,
  currentVersion: string,
  eligibility: AutoUpdateEligibility,
  expectedReturnSec: number,
): AutoUpdateStatusSnapshot {
  const effectivePending = state.includeExtensions ? state.pendingExtensions : [];
  const hasUpdate = hasPendingCliUpdate(state, currentVersion) || effectivePending.length > 0;
  return {
    ...state,
    pendingExtensions: effectivePending,
    currentVersion,
    eligible: eligibility.eligible,
    ineligibleReason: eligibility.ineligibleReason,
    ineligibleMessage: eligibility.ineligibleMessage,
    canSelfRestart: eligibility.canSelfRestart,
    hasUpdate,
    expectedReturnSec,
  };
}

/**
 * True when a session activity represents an interactive wait state, including
 * bare `waiting-approval` / `waiting-input` states that omit a populated `waiting[]` array.
 */
export function isActivityWaiting(activity?: Activity): boolean {
  if (!activity) return false;
  return (
    activity.state === 'waiting-approval' ||
    activity.state === 'waiting-input' ||
    hasWaiting(activity)
  );
}

export async function isDaemonIdleForUpdate(deps: IdleCheckDeps): Promise<IdleCheckResult> {
  if (deps.hasActiveInteractions?.()) {
    return { idle: false, reason: 'active_interactions', runningCount: 0, waitingCount: 0 };
  }
  let sessions: readonly Session[] | undefined;
  try {
    sessions = await deps.listLocalSessions();
  } catch {
    return { idle: false, reason: 'sessions_unavailable', runningCount: 0, waitingCount: 0 };
  }
  if (!sessions) {
    return { idle: false, reason: 'sessions_unavailable', runningCount: 0, waitingCount: 0 };
  }
  if (deps.hasActiveInteractions?.()) {
    return { idle: false, reason: 'active_interactions', runningCount: 0, waitingCount: 0 };
  }
  let runningCount = 0;
  let waitingCount = 0;
  for (const session of sessions) {
    if (session.activity?.state === 'running') runningCount += 1;
    if (isActivityWaiting(session.activity)) {
      waitingCount += 1;
    }
  }
  if (runningCount > 0) {
    return { idle: false, reason: 'session_running', runningCount, waitingCount };
  }
  if (waitingCount > 0) {
    return { idle: false, reason: 'session_waiting', runningCount, waitingCount };
  }
  return { idle: true, runningCount: 0, waitingCount: 0 };
}

export function hasPendingCliUpdate(state: AutoUpdateState, currentVersion: string): boolean {
  return isSafeAutoUpdateVersion(
    currentVersion,
    state.lastKnownLatest,
    state.skippedVersions,
    '@ai-pier/cli',
  );
}

export function isBackedOff(state: AutoUpdateState, nowMs: number): boolean {
  if (!state.pausedUntil) return false;
  const ts = Date.parse(state.pausedUntil);
  return Number.isFinite(ts) && ts > nowMs;
}

export interface IdleCycleContext {
  stateDir: string;
  currentVersion: string;
  state: AutoUpdateState;
  now: () => number;
  busyRetryMs: number;
  nextIntervalMs: (intervalMin: number) => number;
  scheduleNext: (delayMs: number) => void;
  evaluateEligibility: () => Promise<AutoUpdateEligibility>;
  listLocalSessions: () => Promise<readonly Session[] | undefined>;
  hasActiveInteractions?: () => boolean;
  claimRestart?: () => Promise<RestartClaim>;
  releaseRestartClaim?: () => void;
  runClaimedTrigger?: (trigger: () => Promise<void>) => Promise<void>;
  isClosedOrDraining: () => boolean;
  getIdleSinceMs: () => number | null;
  setIdleSinceMs: (value: number | null) => void;
  triggerUpgradeAndRecord: (plan: AutoUpdateApplyPlan) => Promise<void>;
  log?: AutoUpdateLogger;
}

export async function runIdleCycle(ctx: IdleCycleContext): Promise<void> {
  const idleCheck = await isDaemonIdleForUpdate({
    listLocalSessions: ctx.listLocalSessions,
    hasActiveInteractions: ctx.hasActiveInteractions,
  });
  if (!idleCheck.idle) {
    ctx.setIdleSinceMs(null);
    if (ctx.state.phase !== 'deferred_busy') {
      updateAutoUpdateRuntimeState(ctx.stateDir, (latest) => ({
        ...latest,
        phase: 'deferred_busy',
      }));
    }
    ctx.log?.info?.(
      {
        reason: idleCheck.reason,
        runningCount: idleCheck.runningCount,
        waitingCount: idleCheck.waitingCount,
      },
      'pier.auto_update.deferred_busy',
    );
    ctx.scheduleNext(ctx.busyRetryMs);
    return;
  }

  const graceMs = ctx.state.idleGraceSec * 1000;
  const checkNowMs = ctx.now();
  const currentIdleSince = ctx.getIdleSinceMs();
  if (currentIdleSince === null) {
    ctx.setIdleSinceMs(checkNowMs);
    if (ctx.state.phase !== 'update_available') {
      updateAutoUpdateRuntimeState(ctx.stateDir, (latest) => ({
        ...latest,
        phase: 'update_available',
      }));
    }
    ctx.scheduleNext(Math.min(graceMs, ctx.busyRetryMs));
    return;
  }
  if (checkNowMs - currentIdleSince < graceMs) {
    ctx.scheduleNext(Math.min(graceMs - (checkNowMs - currentIdleSince), ctx.busyRetryMs));
    return;
  }

  // Atomic pre-handoff gate: re-read config/eligibility, acquire restart mutex, and re-verify idle.
  const capturedIdleSince = currentIdleSince;
  const latestEligibility = await ctx.evaluateEligibility();
  const latestState = readAutoUpdateState(ctx.stateDir);
  if (
    !latestState.enabled ||
    latestState.mode !== 'idle' ||
    !latestEligibility.eligible ||
    !latestEligibility.entryScript ||
    hasInProgressUpgrade(ctx.stateDir)
  ) {
    ctx.setIdleSinceMs(null);
    return;
  }

  if (!resolveExecutablePlan(latestState, ctx.currentVersion, latestEligibility.entryScript)) {
    ctx.setIdleSinceMs(null);
    ctx.scheduleNext(ctx.nextIntervalMs(latestState.checkIntervalMin));
    return;
  }

  if (ctx.claimRestart) {
    const claim = await ctx.claimRestart();
    if (!claim.ok) {
      ctx.log?.info?.({ code: claim.code }, 'pier.auto_update.deferred_restart_busy');
      ctx.scheduleNext(ctx.busyRetryMs);
      return;
    }
  }

  const finalIdle = await isDaemonIdleForUpdate({
    listLocalSessions: ctx.listLocalSessions,
    hasActiveInteractions: ctx.hasActiveInteractions,
  });
  if (ctx.getIdleSinceMs() !== capturedIdleSince || !finalIdle.idle || ctx.isClosedOrDraining()) {
    ctx.releaseRestartClaim?.();
    ctx.setIdleSinceMs(null);
    updateAutoUpdateRuntimeState(ctx.stateDir, (latest) => ({
      ...latest,
      phase: 'deferred_busy',
    }));
    ctx.scheduleNext(ctx.busyRetryMs);
    return;
  }

  const postClaimState = readAutoUpdateState(ctx.stateDir);
  if (!postClaimState.enabled || postClaimState.mode !== 'idle') {
    ctx.releaseRestartClaim?.();
    ctx.setIdleSinceMs(null);
    return;
  }
  const plan = resolveExecutablePlan(
    postClaimState,
    ctx.currentVersion,
    latestEligibility.entryScript,
  );
  if (!plan) {
    ctx.releaseRestartClaim?.();
    ctx.setIdleSinceMs(null);
    ctx.scheduleNext(ctx.nextIntervalMs(postClaimState.checkIntervalMin));
    return;
  }
  ctx.log?.info?.(
    {
      mode: 'idle',
      targetVersion: plan.targetVersion ?? ctx.currentVersion,
      extensionCount: plan.pendingExtensions.length,
    },
    'pier.auto_update.applying',
  );
  const execute = () => ctx.triggerUpgradeAndRecord(plan);
  try {
    await (ctx.runClaimedTrigger ? ctx.runClaimedTrigger(execute) : execute());
  } catch {
    if (!ctx.runClaimedTrigger) ctx.releaseRestartClaim?.();
    ctx.scheduleNext(ctx.nextIntervalMs(readAutoUpdateState(ctx.stateDir).checkIntervalMin));
  }
}

export async function runManualIdleApply(ctx: {
  stateDir: string;
  currentVersion: string;
  entryScript: string;
  now: () => number;
  listLocalSessions: () => Promise<readonly Session[] | undefined>;
  hasActiveInteractions?: () => boolean;
  getActivitySeq: () => number;
  getGeneration: () => number;
  isClosedOrDraining: () => boolean;
  resetIdleSince: () => void;
  abort: () => void;
  triggerUpgradeAndRecord: (plan: AutoUpdateApplyPlan) => Promise<void>;
}): Promise<void> {
  const capturedGeneration = ctx.getGeneration();
  const seqBefore = ctx.getActivitySeq();
  const finalIdle = await isDaemonIdleForUpdate({
    listLocalSessions: ctx.listLocalSessions,
    hasActiveInteractions: ctx.hasActiveInteractions,
  });
  if (ctx.getGeneration() !== capturedGeneration || ctx.isClosedOrDraining()) {
    ctx.abort();
    return;
  }
  if (!finalIdle.idle || ctx.getActivitySeq() !== seqBefore || ctx.hasActiveInteractions?.()) {
    ctx.abort();
    ctx.resetIdleSince();
    updateAutoUpdateRuntimeState(
      ctx.stateDir,
      (latest) => ({ ...latest, phase: 'deferred_busy' }),
      { allowDeferredWhenDisabled: true },
    );
    return;
  }
  const latestState = readAutoUpdateState(ctx.stateDir);
  const snoozedTs = latestState.snoozedUntil ? Date.parse(latestState.snoozedUntil) : NaN;
  if (latestState.mode !== 'idle' || (Number.isFinite(snoozedTs) && snoozedTs > ctx.now())) {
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
