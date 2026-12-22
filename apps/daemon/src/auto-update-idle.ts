import type { Session } from '@ai-pier/core';
import type {
  AutoUpdateConfigPatch,
  AutoUpdateEligibility,
  AutoUpdateState,
  PendingExtensionUpdate,
} from './auto-update-config.ts';
import {
  isSafeAutoUpdateVersion,
  type checkForUpdates,
  type FetchLike,
} from './auto-update-checker.ts';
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
  initialDelayMs?: number;
  postRestartReconcileDelayMs?: number;
  log?: AutoUpdateLogger;
}

export interface AutoUpdateScheduler {
  start(): void;
  close(): void;
  notifyActivity(): void;
  isUpdatingForRestart(): boolean;
  getStatus(): Promise<AutoUpdateStatusSnapshot>;
  updateConfig(patch: AutoUpdateConfigPatch): Promise<AutoUpdateStatusSnapshot>;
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
