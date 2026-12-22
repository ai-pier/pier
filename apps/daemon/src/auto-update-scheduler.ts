import {
  AUTO_UPDATE_FAILURE_BACKOFF_MS,
  appendSkippedVersions,
  evaluateAutoUpdateEligibility,
  hasInProgressUpgrade,
  isTransientUpgradeFailure,
  patchAutoUpdateConfig,
  readAutoUpdateState,
  reconcilePostRestartUpgradeState,
  updateAutoUpdateRuntimeState,
  type AutoUpdateConfigPatch,
  type AutoUpdateEligibility,
  type AutoUpdateState,
} from './auto-update-config.ts';
import { checkForUpdates, type CheckUpdatesResult } from './auto-update-checker.ts';
import {
  hasPendingCliUpdate,
  isBackedOff,
  isDaemonIdleForUpdate,
  type AutoUpdateApplyPlan,
  type AutoUpdateApplyResult,
  type AutoUpdateLogger,
  type AutoUpdateScheduler,
  type AutoUpdateSchedulerDeps,
  type AutoUpdateStatusSnapshot,
  type IdleCheckDeps,
  type IdleCheckResult,
} from './auto-update-idle.ts';

export {
  isDaemonIdleForUpdate,
  type AutoUpdateApplyPlan,
  type AutoUpdateApplyResult,
  type AutoUpdateLogger,
  type AutoUpdateScheduler,
  type AutoUpdateSchedulerDeps,
  type AutoUpdateStatusSnapshot,
  type IdleCheckDeps,
  type IdleCheckResult,
};

export const AUTO_UPDATE_BUSY_RETRY_MS = 60_000;
export const AUTO_UPDATE_IN_PROGRESS_RETRY_MS = 5_000;
export const AUTO_UPDATE_POST_RESTART_RECONCILE_DELAY_MS = 3_000;
export const AUTO_UPDATE_INITIAL_DELAY_MIN_MS = 30_000;
export const AUTO_UPDATE_INITIAL_DELAY_MAX_MS = 90_000;
export const AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC = 180;

export function createAutoUpdateScheduler(deps: AutoUpdateSchedulerDeps): AutoUpdateScheduler {
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? Math.random;
  const busyRetryMs = deps.busyRetryMs ?? AUTO_UPDATE_BUSY_RETRY_MS;
  const reconcileDelayMs =
    deps.postRestartReconcileDelayMs ?? AUTO_UPDATE_POST_RESTART_RECONCILE_DELAY_MS;
  const checkImpl = deps.checkUpdatesImpl ?? checkForUpdates;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let started = false;
  let idleSinceMs: number | null = null;
  let updatingForRestart = false;
  let inFlightCheck: Promise<AutoUpdateStatusSnapshot> | undefined;
  let inFlightCycle: Promise<void> | undefined;
  let abortController = new AbortController();

  function clearCycleTimer() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function scheduleNext(delayMs: number) {
    if (closed || !started) return;
    clearCycleTimer();
    timer = setTimeout(
      () => {
        timer = undefined;
        void runCycleNow();
      },
      Math.max(10, Math.round(delayMs)),
    );
    timer.unref();
  }

  function computeJitteredIntervalMs(intervalMin: number): number {
    return Math.max(1000, Math.round(intervalMin * 60_000 * (0.9 + random() * 0.2)));
  }

  function reconcileState(): AutoUpdateState {
    try {
      return reconcilePostRestartUpgradeState(deps.stateDir, deps.currentVersion, now());
    } catch (error) {
      deps.log?.warn?.(
        { error: error instanceof Error ? error.message : String(error) },
        'pier.auto_update.reconcile_failed',
      );
      return readAutoUpdateState(deps.stateDir);
    }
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
    const effectivePending = state.includeExtensions ? state.pendingExtensions : [];
    const hasUpdate =
      hasPendingCliUpdate(state, deps.currentVersion) || effectivePending.length > 0;
    return {
      ...state,
      pendingExtensions: effectivePending,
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
    return buildSnapshot(reconcileState(), await evaluateEligibility());
  }

  async function executeCheck(): Promise<AutoUpdateStatusSnapshot> {
    const before = reconcileState();
    updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({ ...latest, phase: 'checking' }));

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
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 512);
      const failed = updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({
        ...latest,
        lastCheckedAt: new Date(now()).toISOString(),
        phase: 'failed',
        lastError: message,
      }));
      deps.log?.warn?.({ error: message }, 'pier.auto_update.check_failed');
      return buildSnapshot(failed, await evaluateEligibility());
    }

    const partialError = result.errors.length > 0 ? result.errors.join('; ').slice(0, 512) : null;
    const updated = updateAutoUpdateRuntimeState(deps.stateDir, (latest) => {
      const filteredExtensions = latest.includeExtensions ? result.pendingExtensions : [];
      const hasEffectiveUpdate = result.cliUpdateAvailable || filteredExtensions.length > 0;
      const nextPhase = hasEffectiveUpdate
        ? latest.phase === 'deferred_busy' && latest.enabled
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
        phase: nextPhase,
        lastError: partialError,
      };
    });
    if (!updated.lastKnownLatest && updated.pendingExtensions.length === 0) idleSinceMs = null;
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
    reconcileState();
    const next = patchAutoUpdateConfig(deps.stateDir, patch);
    const eligibility = await evaluateEligibility();
    if (!next.enabled) {
      idleSinceMs = null;
      clearCycleTimer();
    } else if (started && eligibility.eligible) {
      scheduleNext(computeJitteredIntervalMs(next.checkIntervalMin));
    }
    return buildSnapshot(next, eligibility);
  }

  async function triggerUpgradeAndRecord(plan: AutoUpdateApplyPlan): Promise<void> {
    updatingForRestart = true;
    updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({
      ...latest,
      phase: 'updating',
      lastAttemptAt: new Date(now()).toISOString(),
      lastError: null,
    }));
    try {
      await deps.triggerUpgrade(plan);
    } catch (error) {
      updatingForRestart = false;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 512);
      const shouldBlacklist = !isTransientUpgradeFailure(message);
      updateAutoUpdateRuntimeState(deps.stateDir, (latest) => {
        const additions: string[] = [];
        if (shouldBlacklist) {
          if (plan.targetVersion && plan.targetVersion !== deps.currentVersion) {
            additions.push(plan.targetVersion);
          } else {
            for (const ext of plan.pendingExtensions) {
              additions.push(`${ext.packageName}@${ext.latestVersion}`);
            }
          }
        }
        const skippedVersions = appendSkippedVersions(latest.skippedVersions, additions);
        return {
          ...latest,
          phase: 'failed',
          lastError: message,
          pausedUntil: new Date(now() + AUTO_UPDATE_FAILURE_BACKOFF_MS).toISOString(),
          skippedVersions,
          lastKnownLatest:
            plan.targetVersion && skippedVersions.includes(plan.targetVersion)
              ? null
              : latest.lastKnownLatest,
        };
      });
      idleSinceMs = null;
      deps.log?.error?.({ error: message }, 'pier.auto_update.apply_failed');
      throw error;
    }
  }

  async function prepareApply(options: { force?: boolean } = {}): Promise<AutoUpdateApplyResult> {
    const force = options.force === true;
    reconcileState();
    const eligibility = await evaluateEligibility();
    if (!eligibility.eligible || !eligibility.entryScript) {
      throw new Error(eligibility.ineligibleMessage ?? '当前环境不支持自动更新与重启。');
    }

    let snapshot = await getStatus();
    if (!force && isBackedOff(snapshot, now())) {
      return {
        applied: false,
        reason: 'backed_off',
        pausedUntil: snapshot.pausedUntil,
        expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
        targetVersion: null,
        pendingExtensions: [],
        status: snapshot,
      };
    }

    if (!snapshot.hasUpdate && (!snapshot.lastCheckedAt || force)) {
      snapshot = await checkNow();
    }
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

    if (!force) {
      const idleCheck = await isDaemonIdleForUpdate({
        listLocalSessions: deps.listLocalSessions,
        hasActiveInteractions: deps.hasActiveInteractions,
      });
      if (!idleCheck.idle) {
        return {
          applied: false,
          reason: 'daemon_busy',
          busyReason: idleCheck.reason,
          expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
          targetVersion: null,
          pendingExtensions: [],
          status: snapshot,
        };
      }
    }

    const latestConfig = readAutoUpdateState(deps.stateDir);
    const effectiveExtensions = latestConfig.includeExtensions ? snapshot.pendingExtensions : [];
    const cliTarget = hasPendingCliUpdate(latestConfig, deps.currentVersion)
      ? (latestConfig.lastKnownLatest ?? undefined)
      : undefined;
    if (!cliTarget && effectiveExtensions.length === 0) {
      return {
        applied: false,
        reason: 'up_to_date',
        expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
        targetVersion: null,
        pendingExtensions: [],
        status: buildSnapshot(latestConfig, eligibility),
      };
    }

    const plan: AutoUpdateApplyPlan = {
      entryScript: eligibility.entryScript,
      ...(cliTarget ? { targetVersion: cliTarget } : {}),
      pendingExtensions: effectiveExtensions,
    };

    return {
      applied: true,
      expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
      targetVersion: cliTarget ?? null,
      pendingExtensions: [...effectiveExtensions],
      trigger: async () => {
        if (force) {
          updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({
            ...latest,
            pausedUntil: null,
          }));
        }
        await triggerUpgradeAndRecord(plan);
      },
      status: snapshot,
    };
  }

  async function runCycleInternal(): Promise<void> {
    if (closed || deps.isDraining?.()) return;
    if (hasInProgressUpgrade(deps.stateDir)) {
      scheduleNext(AUTO_UPDATE_IN_PROGRESS_RETRY_MS);
      return;
    }

    let state = reconcileState();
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
    if (
      !lastCheckedMs ||
      !Number.isFinite(lastCheckedMs) ||
      currentNow - lastCheckedMs >= intervalMs
    ) {
      const checked = await checkNow();
      state = readAutoUpdateState(deps.stateDir);
      if (!state.enabled) {
        idleSinceMs = null;
        return;
      }
      if (!checked.hasUpdate) {
        scheduleNext(computeJitteredIntervalMs(state.checkIntervalMin));
        return;
      }
    }

    const effectiveExtensions = state.includeExtensions ? state.pendingExtensions : [];
    if (!hasPendingCliUpdate(state, deps.currentVersion) && effectiveExtensions.length === 0) {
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
        updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({
          ...latest,
          phase: 'deferred_busy',
        }));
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
        updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({
          ...latest,
          phase: 'update_available',
        }));
      }
      scheduleNext(Math.min(graceMs, busyRetryMs));
      return;
    }
    if (checkNowMs - idleSinceMs < graceMs) {
      scheduleNext(Math.min(graceMs - (checkNowMs - idleSinceMs), busyRetryMs));
      return;
    }

    // Atomic pre-handoff gate: re-read config/eligibility, acquire restart mutex, and re-verify idle.
    const capturedIdleSince = idleSinceMs;
    const latestEligibility = await evaluateEligibility();
    const latestState = readAutoUpdateState(deps.stateDir);
    if (
      !latestState.enabled ||
      !latestEligibility.eligible ||
      !latestEligibility.entryScript ||
      hasInProgressUpgrade(deps.stateDir)
    ) {
      idleSinceMs = null;
      return;
    }

    const finalExtensions = latestState.includeExtensions ? latestState.pendingExtensions : [];
    const finalCliTarget = hasPendingCliUpdate(latestState, deps.currentVersion)
      ? (latestState.lastKnownLatest ?? undefined)
      : undefined;
    if (!finalCliTarget && finalExtensions.length === 0) {
      idleSinceMs = null;
      scheduleNext(computeJitteredIntervalMs(latestState.checkIntervalMin));
      return;
    }

    if (deps.claimRestart) {
      const claim = await deps.claimRestart();
      if (!claim.ok) {
        deps.log?.info?.({ code: claim.code }, 'pier.auto_update.deferred_restart_busy');
        scheduleNext(busyRetryMs);
        return;
      }
    }

    const finalIdle = await isDaemonIdleForUpdate({
      listLocalSessions: deps.listLocalSessions,
      hasActiveInteractions: deps.hasActiveInteractions,
    });
    if (idleSinceMs !== capturedIdleSince || !finalIdle.idle || closed || deps.isDraining?.()) {
      deps.releaseRestartClaim?.();
      idleSinceMs = null;
      updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({
        ...latest,
        phase: 'deferred_busy',
      }));
      scheduleNext(busyRetryMs);
      return;
    }

    const plan: AutoUpdateApplyPlan = {
      entryScript: latestEligibility.entryScript,
      ...(finalCliTarget ? { targetVersion: finalCliTarget } : {}),
      pendingExtensions: finalExtensions,
    };
    deps.log?.info?.(
      {
        targetVersion: plan.targetVersion ?? deps.currentVersion,
        extensionCount: plan.pendingExtensions.length,
      },
      'pier.auto_update.applying',
    );
    const execute = () => triggerUpgradeAndRecord(plan);
    try {
      await (deps.runClaimedTrigger ? deps.runClaimedTrigger(execute) : execute());
    } catch {
      scheduleNext(computeJitteredIntervalMs(readAutoUpdateState(deps.stateDir).checkIntervalMin));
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
    reconcileState();
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      if (!closed) reconcileState();
    }, reconcileDelayMs);
    reconcileTimer.unref();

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
    updatingForRestart = false;
    clearCycleTimer();
    if (reconcileTimer !== undefined) {
      clearTimeout(reconcileTimer);
      reconcileTimer = undefined;
    }
    abortController.abort();
  }

  return {
    start,
    close,
    notifyActivity: () => {
      idleSinceMs = null;
    },
    isUpdatingForRestart: () => updatingForRestart,
    getStatus,
    updateConfig,
    checkNow,
    prepareApply,
    runCycleNow,
  };
}
