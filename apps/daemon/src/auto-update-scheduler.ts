import {
  AUTO_UPDATE_WRITE_DRAIN_MAX_MS,
  evaluateAutoUpdateEligibility,
  hasInProgressUpgrade,
  patchAutoUpdateConfig,
  readAutoUpdateState,
  reconcilePostRestartUpgradeState,
  updateAutoUpdateRuntimeState,
  type AutoUpdateConfigPatch,
  type AutoUpdateEligibility,
  type AutoUpdateState,
} from './auto-update-config.ts';
import {
  AUTO_UPDATE_WRITE_DRAIN_POLL_MS,
  deferAutoUpdateState,
  isSnoozed,
  remainingCountdownMs,
  remainingSnoozeMs,
  resolveStartupCountdownDelayMs,
  runCountdownCycle,
  runManualCountdownApply,
  type AutoUpdateDeferInput,
} from './auto-update-countdown.ts';
import { checkForUpdates, type CheckUpdatesResult } from './auto-update-checker.ts';
import type { UpgradeState } from './upgrade-state.ts';
import {
  buildStatusSnapshot,
  computeJitteredIntervalMs,
  isBackedOff,
  isDaemonIdleForUpdate,
  persistApplyFailure,
  persistCheckOutcome,
  resolveExecutablePlan,
  runIdleCycle,
  runManualIdleApply,
  type AutoUpdateApplyPlan,
  type AutoUpdateApplyResult,
  type AutoUpdateLogger,
  type AutoUpdateScheduler,
  type AutoUpdateSchedulerDeps,
  type AutoUpdateStatusSnapshot,
  type IdleCheckDeps,
  type IdleCheckResult,
} from './auto-update-idle.ts';

export { isDaemonIdleForUpdate };
export type {
  AutoUpdateApplyPlan,
  AutoUpdateApplyResult,
  AutoUpdateLogger,
  AutoUpdateScheduler,
  AutoUpdateSchedulerDeps,
  AutoUpdateStatusSnapshot,
  IdleCheckDeps,
  IdleCheckResult,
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
  const writeDrainMaxMs = deps.writeDrainMaxMs ?? AUTO_UPDATE_WRITE_DRAIN_MAX_MS;
  const writeDrainPollMs = deps.writeDrainPollMs ?? AUTO_UPDATE_WRITE_DRAIN_POLL_MS;
  const reconcileDelayMs =
    deps.postRestartReconcileDelayMs ?? AUTO_UPDATE_POST_RESTART_RECONCILE_DELAY_MS;
  const checkImpl = deps.checkUpdatesImpl ?? checkForUpdates;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let started = false;
  let idleSinceMs: number | null = null;
  let activitySeq = 0;
  let countdownGeneration = 0;
  let updatingForRestart = false;
  let maintenancePhase: UpgradeState['phase'] | null = null;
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

  function nextIntervalMs(intervalMin: number): number {
    return computeJitteredIntervalMs(intervalMin, random);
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
    return buildStatusSnapshot(
      state,
      deps.currentVersion,
      eligibility,
      AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
    );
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

    const updated = persistCheckOutcome(deps.stateDir, result);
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
    if (patch.enabled === false || patch.mode !== undefined) {
      countdownGeneration += 1;
      clearCycleTimer();
    }
    reconcileState();
    const next = patchAutoUpdateConfig(deps.stateDir, patch);
    const eligibility = await evaluateEligibility();
    if (!next.enabled) {
      idleSinceMs = null;
      clearCycleTimer();
    } else if (started && eligibility.eligible) {
      const remaining = next.mode === 'countdown' ? remainingCountdownMs(next, now()) : null;
      if (remaining !== null && remaining > 0) {
        scheduleNext(remaining);
      } else {
        scheduleNext(nextIntervalMs(next.checkIntervalMin));
      }
    }
    return buildSnapshot(next, eligibility);
  }

  async function deferUpdate(input: AutoUpdateDeferInput = {}): Promise<AutoUpdateStatusSnapshot> {
    countdownGeneration += 1;
    clearCycleTimer();
    reconcileState();
    const currentNow = now();
    const next = deferAutoUpdateState(deps.stateDir, deps.currentVersion, input, currentNow);
    const eligibility = await evaluateEligibility();
    if (started && next.enabled && eligibility.eligible) {
      if (isSnoozed(next, currentNow)) {
        scheduleNext(
          Math.min(remainingSnoozeMs(next, currentNow), nextIntervalMs(next.checkIntervalMin)),
        );
      } else {
        scheduleNext(nextIntervalMs(next.checkIntervalMin));
      }
    }
    return buildSnapshot(next, eligibility);
  }

  async function triggerUpgradeAndRecord(plan: AutoUpdateApplyPlan): Promise<void> {
    updatingForRestart = true;
    updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({
      ...latest,
      phase: 'updating',
      scheduledApplyAt: null,
      lastAttemptAt: new Date(now()).toISOString(),
      lastError: null,
    }));
    try {
      await deps.triggerUpgrade(plan);
    } catch (error) {
      updatingForRestart = false;
      maintenancePhase = null;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 512);
      persistApplyFailure(deps.stateDir, plan, deps.currentVersion, message, now());
      idleSinceMs = null;
      deps.log?.error?.({ error: message }, 'pier.auto_update.apply_failed');
      throw error;
    }
  }

  async function prepareApply(
    options: { force?: boolean; onAborted?: () => void } = {},
  ): Promise<AutoUpdateApplyResult> {
    const force = options.force === true;
    reconcileState();
    const eligibility = await evaluateEligibility();
    if (!eligibility.eligible || !eligibility.entryScript) {
      throw new Error(eligibility.ineligibleMessage ?? '当前环境不支持自动更新与重启。');
    }

    const decline = (
      reason: AutoUpdateApplyResult['reason'],
      status: AutoUpdateStatusSnapshot,
      extra?: Partial<AutoUpdateApplyResult>,
    ): AutoUpdateApplyResult => ({
      applied: false,
      reason,
      expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
      targetVersion: null,
      pendingExtensions: [],
      status,
      ...extra,
    });

    let snapshot = await getStatus();
    if (!force && isBackedOff(snapshot, now())) {
      return decline('backed_off', snapshot, { pausedUntil: snapshot.pausedUntil });
    }

    if (!snapshot.hasUpdate && (!snapshot.lastCheckedAt || force)) {
      snapshot = await checkNow();
    }
    if (!snapshot.hasUpdate) return decline('up_to_date', snapshot);

    const latestConfig = readAutoUpdateState(deps.stateDir);
    if (!force && latestConfig.mode === 'idle') {
      const idleCheck = await isDaemonIdleForUpdate({
        listLocalSessions: deps.listLocalSessions,
        hasActiveInteractions: deps.hasActiveInteractions,
      });
      if (!idleCheck.idle)
        return decline('daemon_busy', snapshot, { busyReason: idleCheck.reason });
    }

    const plan = resolveExecutablePlan(latestConfig, deps.currentVersion, eligibility.entryScript);
    if (!plan) return decline('up_to_date', buildSnapshot(latestConfig, eligibility));

    return {
      applied: true,
      expectedReturnSec: AUTO_UPDATE_UPGRADE_EXPECTED_RETURN_SEC,
      targetVersion: plan.targetVersion ?? null,
      pendingExtensions: [...plan.pendingExtensions],
      trigger: async () => {
        let released = false;
        const abort = () => {
          if (released) return;
          released = true;
          if (options.onAborted) {
            options.onAborted();
          } else {
            deps.releaseRestartClaim?.();
          }
        };
        if (force) {
          countdownGeneration += 1;
          clearCycleTimer();
          updateAutoUpdateRuntimeState(deps.stateDir, (latest) => ({
            ...latest,
            pausedUntil: null,
            scheduledApplyAt: null,
            snoozedUntil: null,
          }));
          try {
            await triggerUpgradeAndRecord(plan);
          } catch (error) {
            abort();
            throw error;
          }
          return;
        }
        if (readAutoUpdateState(deps.stateDir).mode === 'countdown') {
          await runManualCountdownApply({
            stateDir: deps.stateDir,
            currentVersion: deps.currentVersion,
            entryScript: plan.entryScript,
            now,
            writeDrainMaxMs,
            writeDrainPollMs,
            hasActiveWrites: deps.hasActiveWrites,
            isClosedOrDraining: () => closed || Boolean(deps.isDraining?.()),
            getGeneration: () => countdownGeneration,
            cancelCountdown: () => {
              countdownGeneration += 1;
              clearCycleTimer();
              return countdownGeneration;
            },
            abort,
            triggerUpgradeAndRecord,
          });
          return;
        }
        await runManualIdleApply({
          stateDir: deps.stateDir,
          currentVersion: deps.currentVersion,
          entryScript: plan.entryScript,
          now,
          listLocalSessions: deps.listLocalSessions,
          hasActiveInteractions: deps.hasActiveInteractions,
          getActivitySeq: () => activitySeq,
          getGeneration: () => countdownGeneration,
          isClosedOrDraining: () => closed || Boolean(deps.isDraining?.()),
          resetIdleSince: () => {
            idleSinceMs = null;
          },
          abort,
          triggerUpgradeAndRecord,
        });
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
        Math.min(Math.max(remaining, busyRetryMs), nextIntervalMs(state.checkIntervalMin)),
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
        scheduleNext(nextIntervalMs(state.checkIntervalMin));
        return;
      }
    }

    if (!resolveExecutablePlan(state, deps.currentVersion, eligibility.entryScript)) {
      idleSinceMs = null;
      scheduleNext(nextIntervalMs(state.checkIntervalMin));
      return;
    }

    if (state.mode === 'countdown') {
      await runCountdownCycle({
        stateDir: deps.stateDir,
        currentVersion: deps.currentVersion,
        state,
        entryScript: eligibility.entryScript,
        now,
        busyRetryMs,
        writeDrainMaxMs,
        writeDrainPollMs,
        nextIntervalMs,
        scheduleNext,
        evaluateEligibility,
        claimRestart: deps.claimRestart,
        releaseRestartClaim: deps.releaseRestartClaim,
        runClaimedTrigger: deps.runClaimedTrigger,
        hasActiveWrites: deps.hasActiveWrites,
        isClosedOrDraining: () => closed || Boolean(deps.isDraining?.()),
        getGeneration: () => countdownGeneration,
        triggerUpgradeAndRecord,
        log: deps.log,
      });
      return;
    }

    await runIdleCycle({
      stateDir: deps.stateDir,
      currentVersion: deps.currentVersion,
      state,
      now,
      busyRetryMs,
      nextIntervalMs,
      scheduleNext,
      evaluateEligibility,
      listLocalSessions: deps.listLocalSessions,
      hasActiveInteractions: deps.hasActiveInteractions,
      claimRestart: deps.claimRestart,
      releaseRestartClaim: deps.releaseRestartClaim,
      runClaimedTrigger: deps.runClaimedTrigger,
      isClosedOrDraining: () => closed || Boolean(deps.isDraining?.()),
      getIdleSinceMs: () => idleSinceMs,
      setIdleSinceMs: (value) => {
        idleSinceMs = value;
      },
      triggerUpgradeAndRecord,
      log: deps.log,
    });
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
    const startupCountdownMs = resolveStartupCountdownDelayMs(deps.stateDir, state, now());
    if (startupCountdownMs !== null) {
      scheduleNext(startupCountdownMs);
      return;
    }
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
    countdownGeneration += 1;
    updatingForRestart = false;
    maintenancePhase = null;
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
      activitySeq += 1;
      idleSinceMs = null;
    },
    notifyMaintenancePhase: (phase) => {
      maintenancePhase = phase;
      if (
        phase === 'failed' ||
        phase === 'rolled_back' ||
        phase === 'completed' ||
        phase === null
      ) {
        updatingForRestart = false;
        if (phase !== null) {
          deps.releaseRestartClaim?.();
          reconcileState();
        }
      }
    },
    isUpdatingForRestart: () => updatingForRestart,
    isRestartFreezeActive: () =>
      maintenancePhase === 'restarting' || (updatingForRestart && Boolean(deps.isDraining?.())),
    getStatus,
    updateConfig,
    deferUpdate,
    checkNow,
    prepareApply,
    runCycleNow,
  };
}
