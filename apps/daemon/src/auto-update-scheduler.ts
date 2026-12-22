import type { Session } from '@ai-pier/core';
import {
  AUTO_UPDATE_FAILURE_BACKOFF_MS,
  evaluateAutoUpdateEligibility,
  patchAutoUpdateConfig,
  readAutoUpdateState,
  reconcilePostRestartUpgradeState,
  writeAutoUpdateState,
  type AutoUpdateConfigPatch,
  type AutoUpdateEligibility,
  type AutoUpdateState,
  type PendingExtensionUpdate,
} from './auto-update-config.ts';
import {
  checkForUpdates,
  isSafeAutoUpdateVersion,
  type CheckUpdatesResult,
  type FetchLike,
} from './auto-update-checker.ts';
import type { SelfRestartEvidence } from './workspace-restart.ts';

export const AUTO_UPDATE_BUSY_RETRY_MS = 60_000;
export const AUTO_UPDATE_INITIAL_DELAY_MIN_MS = 30_000;
export const AUTO_UPDATE_INITIAL_DELAY_MAX_MS = 90_000;
export const AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC = 180;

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

export async function isDaemonIdleForUpdate(deps: IdleCheckDeps): Promise<IdleCheckResult> {
  if (deps.hasActiveInteractions?.()) {
    return {
      idle: false,
      reason: 'active_interactions',
      runningCount: 0,
      waitingCount: 0,
    };
  }
  let sessions: readonly Session[] | undefined;
  try {
    sessions = await deps.listLocalSessions();
  } catch {
    return {
      idle: false,
      reason: 'sessions_unavailable',
      runningCount: 0,
      waitingCount: 0,
    };
  }
  if (!sessions) {
    return {
      idle: false,
      reason: 'sessions_unavailable',
      runningCount: 0,
      waitingCount: 0,
    };
  }
  let runningCount = 0;
  let waitingCount = 0;
  for (const session of sessions) {
    if (session.activity?.state === 'running') runningCount += 1;
    if (Array.isArray(session.activity?.waiting) && session.activity.waiting.length > 0) {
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
  reason?: 'up_to_date';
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
  isDraining?: () => boolean;
  /** Runs the guarded upgrade (extensions + optional CLI + restart/rollback). */
  triggerUpgrade: (plan: AutoUpdateApplyPlan) => Promise<void>;
  /** Optional eligibility overrides for embedders and tests. */
  getSelfRestart?: () => SelfRestartEvidence;
  isControlLockHeld?: () => Promise<boolean>;
  /** Test seams. */
  fetchImpl?: FetchLike;
  checkUpdatesImpl?: typeof checkForUpdates;
  now?: () => number;
  random?: () => number;
  busyRetryMs?: number;
  initialDelayMs?: number;
  log?: AutoUpdateLogger;
}

export interface AutoUpdateScheduler {
  start(): void;
  close(): void;
  notifyActivity(): void;
  getStatus(): Promise<AutoUpdateStatusSnapshot>;
  updateConfig(patch: AutoUpdateConfigPatch): Promise<AutoUpdateStatusSnapshot>;
  checkNow(): Promise<AutoUpdateStatusSnapshot>;
  prepareApply(options?: { force?: boolean }): Promise<AutoUpdateApplyResult>;
  /** Exposed for deterministic unit testing of one scheduling tick. */
  runCycleNow(): Promise<void>;
}

function hasPendingCliUpdate(state: AutoUpdateState, currentVersion: string): boolean {
  return isSafeAutoUpdateVersion(
    currentVersion,
    state.lastKnownLatest,
    state.skippedVersions,
    '@ai-pier/cli',
  );
}

function isBackedOff(state: AutoUpdateState, nowMs: number): boolean {
  if (!state.pausedUntil) return false;
  const ts = Date.parse(state.pausedUntil);
  return Number.isFinite(ts) && ts > nowMs;
}

export function createAutoUpdateScheduler(deps: AutoUpdateSchedulerDeps): AutoUpdateScheduler {
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? Math.random;
  const busyRetryMs = deps.busyRetryMs ?? AUTO_UPDATE_BUSY_RETRY_MS;
  const checkImpl = deps.checkUpdatesImpl ?? checkForUpdates;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let started = false;
  let idleSinceMs: number | null = null;
  let inFlightCheck: Promise<AutoUpdateStatusSnapshot> | undefined;
  let inFlightCycle: Promise<void> | undefined;
  let abortController = new AbortController();

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function scheduleNext(delayMs: number) {
    if (closed || !started) return;
    clearTimer();
    const safeDelay = Math.max(10, Math.round(delayMs));
    timer = setTimeout(() => {
      timer = undefined;
      void runCycleNow();
    }, safeDelay);
    timer.unref();
  }

  function computeJitteredIntervalMs(intervalMin: number): number {
    const baseMs = intervalMin * 60_000;
    const jitterFactor = 0.9 + random() * 0.2;
    return Math.max(1000, Math.round(baseMs * jitterFactor));
  }

  async function evaluateEligibility(): Promise<AutoUpdateEligibility> {
    return evaluateAutoUpdateEligibility({
      stateDir: deps.stateDir,
      env: deps.env,
      entryScript: deps.entryScript,
      selfRestart: deps.getSelfRestart?.(),
      isControlLockHeld: deps.isControlLockHeld,
    });
  }

  function buildSnapshot(
    state: AutoUpdateState,
    eligibility: AutoUpdateEligibility,
  ): AutoUpdateStatusSnapshot {
    const cliHasUpdate = hasPendingCliUpdate(state, deps.currentVersion);
    const hasUpdate = cliHasUpdate || state.pendingExtensions.length > 0;
    return {
      ...state,
      currentVersion: deps.currentVersion,
      eligible: eligibility.eligible,
      ineligibleReason: eligibility.ineligibleReason,
      ineligibleMessage: eligibility.ineligibleMessage,
      canSelfRestart: eligibility.canSelfRestart,
      hasUpdate,
      expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
    };
  }

  async function getStatus(): Promise<AutoUpdateStatusSnapshot> {
    const state = readAutoUpdateState(deps.stateDir);
    const eligibility = await evaluateEligibility();
    return buildSnapshot(state, eligibility);
  }

  async function executeCheck(): Promise<AutoUpdateStatusSnapshot> {
    const before = readAutoUpdateState(deps.stateDir);
    writeAutoUpdateState(deps.stateDir, {
      ...before,
      phase: 'checking',
    });

    let result: CheckUpdatesResult;
    try {
      result = await checkImpl({
        stateDir: deps.stateDir,
        currentVersion: deps.currentVersion,
        includeExtensions: before.includeExtensions,
        skippedVersions: before.skippedVersions,
        cliRegistry: deps.cliRegistry,
        env: deps.env,
        npmrcPath: deps.npmrcPath,
        fetchImpl: deps.fetchImpl,
        signal: abortController.signal,
      });
    } catch (error) {
      const latestState = readAutoUpdateState(deps.stateDir);
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 512);
      const failed = writeAutoUpdateState(deps.stateDir, {
        ...latestState,
        lastCheckedAt: new Date(now()).toISOString(),
        phase: 'failed',
        lastError: message,
      });
      deps.log?.warn?.({ error: message }, 'pier.auto_update.check_failed');
      return buildSnapshot(failed, await evaluateEligibility());
    }

    const latestState = readAutoUpdateState(deps.stateDir);
    const partialError = result.errors.length > 0 ? result.errors.join('; ').slice(0, 512) : null;
    const nextPhase = result.hasUpdate
      ? latestState.phase === 'deferred_busy'
        ? 'deferred_busy'
        : 'update_available'
      : partialError && !result.cliLatest && result.pendingExtensions.length === 0
        ? 'failed'
        : 'idle';

    const updated = writeAutoUpdateState(deps.stateDir, {
      ...latestState,
      lastCheckedAt: result.checkedAt,
      lastKnownLatest: result.cliLatest,
      pendingExtensions: result.pendingExtensions,
      phase: nextPhase,
      lastError: partialError,
    });
    if (!result.hasUpdate) idleSinceMs = null;
    return buildSnapshot(updated, await evaluateEligibility());
  }

  async function checkNow(): Promise<AutoUpdateStatusSnapshot> {
    if (inFlightCheck) return inFlightCheck;
    inFlightCheck = executeCheck().finally(() => {
      inFlightCheck = undefined;
    });
    return inFlightCheck;
  }

  async function updateConfig(patch: AutoUpdateConfigPatch): Promise<AutoUpdateStatusSnapshot> {
    const next = patchAutoUpdateConfig(deps.stateDir, patch);
    const eligibility = await evaluateEligibility();
    if (!next.enabled) {
      idleSinceMs = null;
      clearTimer();
    } else if (started && eligibility.eligible) {
      scheduleNext(computeJitteredIntervalMs(next.checkIntervalMin));
    }
    return buildSnapshot(next, eligibility);
  }

  async function triggerUpgradeAndRecord(plan: AutoUpdateApplyPlan): Promise<void> {
    const current = readAutoUpdateState(deps.stateDir);
    writeAutoUpdateState(deps.stateDir, {
      ...current,
      phase: 'updating',
      lastAttemptAt: new Date(now()).toISOString(),
      lastError: null,
    });
    try {
      await deps.triggerUpgrade(plan);
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 512);
      const after = readAutoUpdateState(deps.stateDir);
      writeAutoUpdateState(deps.stateDir, {
        ...after,
        phase: 'failed',
        lastError: message,
        pausedUntil: new Date(now() + AUTO_UPDATE_FAILURE_BACKOFF_MS).toISOString(),
      });
      idleSinceMs = null;
      deps.log?.error?.({ error: message }, 'pier.auto_update.apply_failed');
      throw error;
    }
  }

  async function prepareApply(options: { force?: boolean } = {}): Promise<AutoUpdateApplyResult> {
    const force = options.force === true;
    const eligibility = await evaluateEligibility();
    if (!eligibility.eligible || !eligibility.entryScript) {
      throw new Error(eligibility.ineligibleMessage ?? '当前环境不支持自动更新与重启。');
    }

    let snapshot = await getStatus();
    if (!snapshot.hasUpdate && !snapshot.lastCheckedAt) {
      snapshot = await checkNow();
    }
    if (!snapshot.hasUpdate && !force) {
      return {
        applied: false,
        reason: 'up_to_date',
        expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
        targetVersion: null,
        pendingExtensions: [],
        status: snapshot,
      };
    }

    if (force && !snapshot.hasUpdate) {
      snapshot = await checkNow();
      if (!snapshot.hasUpdate) {
        return {
          applied: false,
          reason: 'up_to_date',
          expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
          targetVersion: null,
          pendingExtensions: [],
          status: snapshot,
        };
      }
    }

    const cliTarget = hasPendingCliUpdate(snapshot, deps.currentVersion)
      ? (snapshot.lastKnownLatest ?? undefined)
      : undefined;
    const plan: AutoUpdateApplyPlan = {
      entryScript: eligibility.entryScript,
      ...(cliTarget ? { targetVersion: cliTarget } : {}),
      pendingExtensions: snapshot.pendingExtensions,
    };

    return {
      applied: true,
      expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
      targetVersion: cliTarget ?? null,
      pendingExtensions: [...snapshot.pendingExtensions],
      trigger: async () => {
        if (force) {
          writeAutoUpdateState(deps.stateDir, {
            ...readAutoUpdateState(deps.stateDir),
            pausedUntil: null,
          });
        }
        await triggerUpgradeAndRecord(plan);
      },
      status: snapshot,
    };
  }

  async function runCycleInternal(): Promise<void> {
    if (closed || deps.isDraining?.()) return;
    let state = readAutoUpdateState(deps.stateDir);
    if (!state.enabled) {
      idleSinceMs = null;
      return;
    }

    const eligibility = await evaluateEligibility();
    if (!eligibility.eligible || !eligibility.entryScript) {
      idleSinceMs = null;
      return;
    }

    const currentNow = now();
    if (isBackedOff(state, currentNow)) {
      const remaining = Date.parse(state.pausedUntil!) - currentNow;
      scheduleNext(
        Math.min(
          Math.max(remaining, busyRetryMs),
          computeJitteredIntervalMs(state.checkIntervalMin),
        ),
      );
      return;
    }

    const intervalMs = state.checkIntervalMin * 60_000;
    const lastCheckedMs = state.lastCheckedAt ? Date.parse(state.lastCheckedAt) : 0;
    const needsCheck =
      !lastCheckedMs || !Number.isFinite(lastCheckedMs) || currentNow - lastCheckedMs >= intervalMs;

    if (needsCheck) {
      const checked = await checkNow();
      state = readAutoUpdateState(deps.stateDir);
      if (!checked.hasUpdate) {
        scheduleNext(computeJitteredIntervalMs(state.checkIntervalMin));
        return;
      }
    }

    const cliHasUpdate = hasPendingCliUpdate(state, deps.currentVersion);
    const hasUpdate = cliHasUpdate || state.pendingExtensions.length > 0;
    if (!hasUpdate) {
      idleSinceMs = null;
      scheduleNext(computeJitteredIntervalMs(state.checkIntervalMin));
      return;
    }

    const idleCheck = await isDaemonIdleForUpdate({
      listLocalSessions: deps.listLocalSessions,
      hasActiveInteractions: deps.hasActiveInteractions,
    });
    if (!idleCheck.idle) {
      idleSinceMs = null;
      if (state.phase !== 'deferred_busy') {
        writeAutoUpdateState(deps.stateDir, {
          ...state,
          phase: 'deferred_busy',
        });
      }
      deps.log?.info?.(
        {
          reason: idleCheck.reason,
          runningCount: idleCheck.runningCount,
          waitingCount: idleCheck.waitingCount,
        },
        'pier.auto_update.deferred_busy',
      );
      scheduleNext(busyRetryMs);
      return;
    }

    const graceMs = state.idleGraceSec * 1000;
    const checkNowMs = now();
    if (idleSinceMs === null) {
      idleSinceMs = checkNowMs;
      if (state.phase !== 'update_available') {
        writeAutoUpdateState(deps.stateDir, {
          ...state,
          phase: 'update_available',
        });
      }
      scheduleNext(Math.min(graceMs, busyRetryMs));
      return;
    }

    const elapsedIdleMs = checkNowMs - idleSinceMs;
    if (elapsedIdleMs < graceMs) {
      scheduleNext(Math.min(graceMs - elapsedIdleMs, busyRetryMs));
      return;
    }

    // Re-check eligibility right before applying.
    const latestEligibility = await evaluateEligibility();
    if (!latestEligibility.eligible || !latestEligibility.entryScript) {
      idleSinceMs = null;
      return;
    }

    const plan: AutoUpdateApplyPlan = {
      entryScript: latestEligibility.entryScript,
      ...(cliHasUpdate && state.lastKnownLatest ? { targetVersion: state.lastKnownLatest } : {}),
      pendingExtensions: state.pendingExtensions,
    };
    deps.log?.info?.(
      {
        targetVersion: plan.targetVersion ?? deps.currentVersion,
        extensionCount: plan.pendingExtensions.length,
      },
      'pier.auto_update.applying',
    );
    try {
      await triggerUpgradeAndRecord(plan);
    } catch {
      const after = readAutoUpdateState(deps.stateDir);
      scheduleNext(computeJitteredIntervalMs(after.checkIntervalMin));
    }
  }

  function runCycleNow(): Promise<void> {
    if (inFlightCycle) return inFlightCycle;
    inFlightCycle = runCycleInternal().finally(() => {
      inFlightCycle = undefined;
    });
    return inFlightCycle;
  }

  function start() {
    if (closed || started) return;
    started = true;
    abortController = new AbortController();
    try {
      reconcilePostRestartUpgradeState(deps.stateDir, deps.currentVersion, now());
    } catch (error) {
      deps.log?.warn?.(
        { error: error instanceof Error ? error.message : String(error) },
        'pier.auto_update.reconcile_failed',
      );
    }
    let state: AutoUpdateState;
    try {
      state = readAutoUpdateState(deps.stateDir);
    } catch {
      return;
    }
    if (!state.enabled) return;
    const initialDelay =
      deps.initialDelayMs ??
      AUTO_UPDATE_INITIAL_DELAY_MIN_MS +
        Math.round(
          random() * (AUTO_UPDATE_INITIAL_DELAY_MAX_MS - AUTO_UPDATE_INITIAL_DELAY_MIN_MS),
        );
    scheduleNext(initialDelay);
  }

  function close() {
    closed = true;
    started = false;
    idleSinceMs = null;
    clearTimer();
    abortController.abort();
  }

  function notifyActivity() {
    idleSinceMs = null;
  }

  return {
    start,
    close,
    notifyActivity,
    getStatus,
    updateConfig,
    checkNow,
    prepareApply,
    runCycleNow,
  };
}
