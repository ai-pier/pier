import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { withDaemonControl } from './daemon-control.ts';
import {
  interruptedUpgrade,
  readUpgrade,
  versionSchema,
  type UpgradeState,
} from './upgrade-state.ts';
import { detectSelfRestart, type SelfRestartEvidence } from './workspace-restart.ts';
import {
  AUTO_UPDATE_DEFAULT_COUNTDOWN_SEC,
  AUTO_UPDATE_DEFAULT_IDLE_GRACE_SEC,
  AUTO_UPDATE_DEFAULT_INTERVAL_MIN,
  AUTO_UPDATE_DEFAULT_MODE,
  AUTO_UPDATE_DEFAULT_SNOOZE_MIN,
  AUTO_UPDATE_FAILURE_BACKOFF_MS,
  AUTO_UPDATE_MAX_COUNTDOWN_SEC,
  AUTO_UPDATE_MAX_IDLE_GRACE_SEC,
  AUTO_UPDATE_MAX_INTERVAL_MIN,
  AUTO_UPDATE_MAX_SKIPPED_VERSIONS,
  AUTO_UPDATE_MAX_SNOOZE_MIN,
  AUTO_UPDATE_MIN_COUNTDOWN_SEC,
  AUTO_UPDATE_MIN_IDLE_GRACE_SEC,
  AUTO_UPDATE_MIN_INTERVAL_MIN,
  AUTO_UPDATE_MIN_SNOOZE_MIN,
  AUTO_UPDATE_WRITE_DRAIN_MAX_MS,
  type AutoUpdateMode,
} from './auto-update-limits.ts';

export {
  AUTO_UPDATE_DEFAULT_COUNTDOWN_SEC,
  AUTO_UPDATE_DEFAULT_IDLE_GRACE_SEC,
  AUTO_UPDATE_DEFAULT_INTERVAL_MIN,
  AUTO_UPDATE_DEFAULT_MODE,
  AUTO_UPDATE_DEFAULT_SNOOZE_MIN,
  AUTO_UPDATE_FAILURE_BACKOFF_MS,
  AUTO_UPDATE_MAX_COUNTDOWN_SEC,
  AUTO_UPDATE_MAX_IDLE_GRACE_SEC,
  AUTO_UPDATE_MAX_INTERVAL_MIN,
  AUTO_UPDATE_MAX_SKIPPED_VERSIONS,
  AUTO_UPDATE_MAX_SNOOZE_MIN,
  AUTO_UPDATE_MIN_COUNTDOWN_SEC,
  AUTO_UPDATE_MIN_IDLE_GRACE_SEC,
  AUTO_UPDATE_MIN_INTERVAL_MIN,
  AUTO_UPDATE_MIN_SNOOZE_MIN,
  AUTO_UPDATE_WRITE_DRAIN_MAX_MS,
  type AutoUpdateMode,
};

export const autoUpdateModeSchema = z.enum(['countdown', 'idle']);

export const autoUpdatePhaseSchema = z.enum([
  'idle',
  'checking',
  'update_available',
  'scheduled',
  'deferred_busy',
  'updating',
  'failed',
]);
export type AutoUpdatePhase = z.infer<typeof autoUpdatePhaseSchema>;

const skippedVersionEntrySchema = z
  .string()
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9.+_@-]{0,127}$/);

const registryUrlSchema = z
  .string()
  .max(512)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Registry must be an http(s) URL');

export const pendingExtensionUpdateSchema = z.strictObject({
  kind: z.enum(['plugin', 'runtime', 'provider-extension']),
  id: z.string().min(1).max(128),
  packageName: z.string().min(1).max(214),
  currentVersion: z.string().min(1).max(64).nullable(),
  latestVersion: versionSchema,
  registry: registryUrlSchema.optional(),
});
export type PendingExtensionUpdate = z.infer<typeof pendingExtensionUpdateSchema>;

export const autoUpdateStateSchema = z.strictObject({
  enabled: z.boolean().default(false),
  mode: autoUpdateModeSchema.default(AUTO_UPDATE_DEFAULT_MODE),
  countdownSec: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_COUNTDOWN_SEC)
    .max(AUTO_UPDATE_MAX_COUNTDOWN_SEC)
    .default(AUTO_UPDATE_DEFAULT_COUNTDOWN_SEC),
  checkIntervalMin: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_INTERVAL_MIN)
    .max(AUTO_UPDATE_MAX_INTERVAL_MIN)
    .default(AUTO_UPDATE_DEFAULT_INTERVAL_MIN),
  idleGraceSec: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_IDLE_GRACE_SEC)
    .max(AUTO_UPDATE_MAX_IDLE_GRACE_SEC)
    .default(AUTO_UPDATE_DEFAULT_IDLE_GRACE_SEC),
  includeExtensions: z.boolean().default(true),
  lastCheckedAt: z.iso.datetime().nullable().default(null),
  lastKnownLatest: versionSchema.nullable().default(null),
  pendingExtensions: z.array(pendingExtensionUpdateSchema).max(64).default([]),
  phase: autoUpdatePhaseSchema.default('idle'),
  scheduledApplyAt: z.iso.datetime().nullable().default(null),
  snoozedUntil: z.iso.datetime().nullable().default(null),
  lastAttemptAt: z.iso.datetime().nullable().default(null),
  lastUpgradedAt: z.iso.datetime().nullable().default(null),
  lastUpgradedVersion: versionSchema.nullable().default(null),
  lastConsumedUpgradeKey: z.string().max(256).nullable().default(null),
  lastError: z.string().max(512).nullable().default(null),
  pausedUntil: z.iso.datetime().nullable().default(null),
  skippedVersions: z
    .array(skippedVersionEntrySchema)
    .max(AUTO_UPDATE_MAX_SKIPPED_VERSIONS)
    .default([]),
});
export type AutoUpdateState = z.infer<typeof autoUpdateStateSchema>;

export const autoUpdateConfigPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  mode: autoUpdateModeSchema.optional(),
  countdownSec: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_COUNTDOWN_SEC)
    .max(AUTO_UPDATE_MAX_COUNTDOWN_SEC)
    .optional(),
  checkIntervalMin: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_INTERVAL_MIN)
    .max(AUTO_UPDATE_MAX_INTERVAL_MIN)
    .optional(),
  idleGraceSec: z
    .number()
    .int()
    .min(AUTO_UPDATE_MIN_IDLE_GRACE_SEC)
    .max(AUTO_UPDATE_MAX_IDLE_GRACE_SEC)
    .optional(),
  includeExtensions: z.boolean().optional(),
});
export type AutoUpdateConfigPatch = z.infer<typeof autoUpdateConfigPatchSchema>;

export type AutoUpdateIneligibleReason =
  | 'not_managed_daemon'
  | 'git_source_workspace'
  | 'external_database_mode'
  | 'interrupted_upgrade'
  | 'control_lock_held';

export interface AutoUpdateEligibility {
  eligible: boolean;
  ineligibleReason: AutoUpdateIneligibleReason | null;
  ineligibleMessage: string | null;
  canSelfRestart: boolean;
  entryScript?: string;
}

export function defaultAutoUpdateState(): AutoUpdateState {
  return autoUpdateStateSchema.parse({});
}

export function autoUpdateConfigFile(stateDir: string): string {
  return join(stateDir, 'auto-update.json');
}

export function readAutoUpdateState(stateDir: string): AutoUpdateState {
  const file = autoUpdateConfigFile(stateDir);
  try {
    const raw = readFileSync(file, 'utf8');
    return autoUpdateStateSchema.parse(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return defaultAutoUpdateState();
    }
    throw error;
  }
}

export function writeAutoUpdateState(stateDir: string, state: AutoUpdateState): AutoUpdateState {
  const validated = autoUpdateStateSchema.parse(state);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(stateDir, 0o700);
  const file = autoUpdateConfigFile(stateDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(validated, null, 2) + '\n', { mode: 0o600, flush: true });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return validated;
}

export function patchAutoUpdateConfig(
  stateDir: string,
  patch: AutoUpdateConfigPatch,
): AutoUpdateState {
  const parsed = autoUpdateConfigPatchSchema.parse(patch);
  const current = readAutoUpdateState(stateDir);
  const nextIncludeExtensions =
    parsed.includeExtensions !== undefined ? parsed.includeExtensions : current.includeExtensions;
  const nextPendingExtensions = nextIncludeExtensions ? current.pendingExtensions : [];
  const nextEnabled = parsed.enabled !== undefined ? parsed.enabled : current.enabled;
  const nextMode = parsed.mode !== undefined ? parsed.mode : current.mode;
  const hasAnyPending = Boolean(current.lastKnownLatest) || nextPendingExtensions.length > 0;
  let nextPhase = current.phase;
  let nextScheduledApplyAt = current.scheduledApplyAt;

  if (!nextEnabled || nextMode !== 'countdown') {
    nextScheduledApplyAt = null;
    if (current.phase === 'scheduled' || (!nextEnabled && current.phase === 'deferred_busy')) {
      nextPhase = hasAnyPending ? 'update_available' : 'idle';
    }
  } else if (parsed.mode === 'countdown' && current.phase === 'deferred_busy') {
    nextPhase = hasAnyPending ? 'update_available' : 'idle';
  }
  if (
    parsed.includeExtensions === false &&
    !current.lastKnownLatest &&
    (nextPhase === 'update_available' || nextPhase === 'scheduled' || nextPhase === 'deferred_busy')
  ) {
    nextPhase = 'idle';
    nextScheduledApplyAt = null;
  }

  const next: AutoUpdateState = {
    ...current,
    enabled: nextEnabled,
    mode: nextMode,
    ...(parsed.countdownSec !== undefined && { countdownSec: parsed.countdownSec }),
    ...(parsed.checkIntervalMin !== undefined && { checkIntervalMin: parsed.checkIntervalMin }),
    ...(parsed.idleGraceSec !== undefined && { idleGraceSec: parsed.idleGraceSec }),
    includeExtensions: nextIncludeExtensions,
    pendingExtensions: nextPendingExtensions,
    scheduledApplyAt: nextScheduledApplyAt,
    phase: nextPhase,
  };
  return writeAutoUpdateState(stateDir, next);
}

/**
 * Atomically merges runtime status updates against the latest persisted config
 * on disk so an in-flight async check or cycle never clobbers concurrent user
 * config edits (`enabled`, `mode`, `countdownSec`, `checkIntervalMin`, `idleGraceSec`,
 * `includeExtensions`).
 */
export function updateAutoUpdateRuntimeState(
  stateDir: string,
  updater: (
    latest: AutoUpdateState,
  ) => Omit<
    AutoUpdateState,
    'enabled' | 'mode' | 'countdownSec' | 'checkIntervalMin' | 'idleGraceSec' | 'includeExtensions'
  >,
  options: { allowDeferredWhenDisabled?: boolean } = {},
): AutoUpdateState {
  const latest = readAutoUpdateState(stateDir);
  const runtime = updater(latest);
  const pendingExtensions = latest.includeExtensions ? runtime.pendingExtensions : [];
  let phase = runtime.phase;
  let scheduledApplyAt = runtime.scheduledApplyAt;
  if (!latest.enabled && !options.allowDeferredWhenDisabled && phase === 'deferred_busy') {
    phase = runtime.lastKnownLatest || pendingExtensions.length > 0 ? 'update_available' : 'idle';
  }
  if (
    (!latest.enabled || latest.mode !== 'countdown') &&
    (phase === 'scheduled' || scheduledApplyAt)
  ) {
    scheduledApplyAt = null;
    if (phase === 'scheduled') {
      phase = runtime.lastKnownLatest || pendingExtensions.length > 0 ? 'update_available' : 'idle';
    }
  }
  if (
    !latest.includeExtensions &&
    !runtime.lastKnownLatest &&
    (phase === 'update_available' || phase === 'scheduled' || phase === 'deferred_busy')
  ) {
    phase = 'idle';
    scheduledApplyAt = null;
  }
  return writeAutoUpdateState(stateDir, {
    enabled: latest.enabled,
    mode: latest.mode,
    countdownSec: latest.countdownSec,
    checkIntervalMin: latest.checkIntervalMin,
    idleGraceSec: latest.idleGraceSec,
    includeExtensions: latest.includeExtensions,
    ...runtime,
    scheduledApplyAt,
    pendingExtensions,
    phase,
  });
}

const IN_PROGRESS_UPGRADE_PHASES = new Set<UpgradeState['phase']>([
  'preparing',
  'installing',
  'restarting',
  'verifying',
  'rolling_back',
]);

export function hasInProgressUpgrade(stateDir: string): boolean {
  try {
    const upgrade = readUpgrade(stateDir);
    return Boolean(upgrade && IN_PROGRESS_UPGRADE_PHASES.has(upgrade.phase));
  } catch {
    return false;
  }
}

const TRANSIENT_FAILURE_RE =
  /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ERR_SOCKET_TIMEOUT|EPIPE|HTTP\s+5\d{2}|HTTP\s+429)\b|network timeout|fetch failed|timed out|socket hang up/i;

export function isTransientUpgradeFailure(message: string): boolean {
  return TRANSIENT_FAILURE_RE.test(message);
}

export function isLocalGitSourceWorkspace(entryScript: string): boolean {
  let target: string;
  try {
    target = realpathSync(entryScript);
  } catch {
    target = resolve(entryScript);
  }
  const segments = target.replaceAll('\\', '/').split('/').filter(Boolean);
  if (segments.includes('node_modules')) return false;
  let dir = dirname(target);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function lockIsBusy(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (typeof cause === 'object' && cause !== null) {
    const errcode = (cause as { errcode?: unknown }).errcode;
    if (errcode === 5 || errcode === 'SQLITE_BUSY') return true;
  }
  return false;
}

export async function isDaemonControlLockHeld(stateDir: string): Promise<boolean> {
  if (!existsSync(join(stateDir, 'daemon-control.sqlite'))) return false;
  try {
    await withDaemonControl(stateDir, async () => undefined);
    return false;
  } catch (error) {
    if (lockIsBusy(error)) return true;
    throw error;
  }
}

export interface EvaluateEligibilityOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  entryScript?: string;
  /** Override for embedders/tests; defaults to `detectSelfRestart(stateDir)`. */
  selfRestart?: SelfRestartEvidence;
  /** Override for tests; defaults to probing `daemon-control.sqlite`. */
  isControlLockHeld?: () => Promise<boolean>;
}

const INELIGIBLE_MESSAGES: Readonly<Record<AutoUpdateIneligibleReason, string>> = {
  not_managed_daemon:
    '当前服务并非后台托管守护进程（例如前台 pier serve），已自动禁用后台自动更新。',
  git_source_workspace:
    '当前运行在本地 Git 源码工作区中，已自动禁用后台自动更新以避免覆盖本地源码。',
  external_database_mode:
    '当前运行在外部数据库 / 多租户容器模式（PIER_DATABASE_URL），已自动禁用后台自动更新。',
  interrupted_upgrade: '检测到尚未恢复的中断升级状态（upgrade-state.json），已暂停后台自动更新。',
  control_lock_held: '检测到另一个升级或重启控制锁正在被持有，已暂停后台自动更新。',
};

export async function evaluateAutoUpdateEligibility(
  options: EvaluateEligibilityOptions,
): Promise<AutoUpdateEligibility> {
  const env = options.env ?? process.env;
  const selfRestart = options.selfRestart ?? detectSelfRestart(options.stateDir);
  const entryScript = options.entryScript ?? selfRestart.entryScript;

  if (env.PIER_DATABASE_URL?.trim()) {
    return {
      eligible: false,
      ineligibleReason: 'external_database_mode',
      ineligibleMessage: INELIGIBLE_MESSAGES.external_database_mode,
      canSelfRestart: selfRestart.canSelfRestart,
      ...(entryScript && { entryScript }),
    };
  }
  if (selfRestart.canSelfRestart !== true) {
    return {
      eligible: false,
      ineligibleReason: 'not_managed_daemon',
      ineligibleMessage: INELIGIBLE_MESSAGES.not_managed_daemon,
      canSelfRestart: false,
      ...(entryScript && { entryScript }),
    };
  }
  if (entryScript && isLocalGitSourceWorkspace(entryScript)) {
    return {
      eligible: false,
      ineligibleReason: 'git_source_workspace',
      ineligibleMessage: INELIGIBLE_MESSAGES.git_source_workspace,
      canSelfRestart: true,
      entryScript,
    };
  }
  if (interruptedUpgrade(options.stateDir)) {
    return {
      eligible: false,
      ineligibleReason: 'interrupted_upgrade',
      ineligibleMessage: INELIGIBLE_MESSAGES.interrupted_upgrade,
      canSelfRestart: true,
      ...(entryScript && { entryScript }),
    };
  }
  const lockHeld = options.isControlLockHeld
    ? await options.isControlLockHeld()
    : await isDaemonControlLockHeld(options.stateDir);
  if (lockHeld) {
    return {
      eligible: false,
      ineligibleReason: 'control_lock_held',
      ineligibleMessage: INELIGIBLE_MESSAGES.control_lock_held,
      canSelfRestart: true,
      ...(entryScript && { entryScript }),
    };
  }

  return {
    eligible: true,
    ineligibleReason: null,
    ineligibleMessage: null,
    canSelfRestart: true,
    ...(entryScript && { entryScript }),
  };
}

export function appendSkippedVersions(
  existing: readonly string[],
  additions: readonly string[],
): string[] {
  const next = [...existing];
  for (const raw of additions) {
    const item = raw.trim();
    if (!item || item === 'latest' || item === 'none') continue;
    if (!skippedVersionEntrySchema.safeParse(item).success) continue;
    const idx = next.indexOf(item);
    if (idx >= 0) next.splice(idx, 1);
    next.push(item);
  }
  return next.slice(-AUTO_UPDATE_MAX_SKIPPED_VERSIONS);
}

/**
 * Idempotently reconciles `auto-update.json` against terminal `upgrade-state.json`
 * outcomes (`completed`, `rolled_back`, `failed`). Safe to call repeatedly across
 * startup, post-restart timers, status queries, checks, and scheduler ticks.
 */
export function reconcilePostRestartUpgradeState(
  stateDir: string,
  currentVersion: string,
  nowMs = Date.now(),
  upgradeOverride?: UpgradeState | null,
): AutoUpdateState {
  const state = readAutoUpdateState(stateDir);
  let upgrade: UpgradeState | undefined;
  if (upgradeOverride !== undefined) {
    upgrade = upgradeOverride ?? undefined;
  } else {
    try {
      upgrade = readUpgrade(stateDir);
    } catch {
      return state;
    }
  }
  if (!upgrade || upgrade.kind !== 'upgrade') return state;
  if (
    upgrade.phase !== 'completed' &&
    upgrade.phase !== 'rolled_back' &&
    upgrade.phase !== 'failed'
  ) {
    return state;
  }

  const upgradeKey = `${upgrade.startedAt}|${upgrade.phase}|${upgrade.targetVersion}|${upgrade.updatedAt}`;
  if (state.lastConsumedUpgradeKey === upgradeKey) return state;

  if (upgrade.phase === 'rolled_back' || upgrade.phase === 'failed') {
    const toSkip: string[] = [];
    const errorText = upgrade.lastError ?? '';
    const shouldBlacklist =
      upgrade.phase === 'rolled_back' || !isTransientUpgradeFailure(errorText);
    if (shouldBlacklist) {
      if (upgrade.targetVersion !== currentVersion) {
        toSkip.push(upgrade.targetVersion);
      } else {
        for (const ext of state.pendingExtensions) {
          toSkip.push(`${ext.packageName}@${ext.latestVersion}`);
        }
      }
    }
    const skippedVersions = appendSkippedVersions(state.skippedVersions, toSkip);
    const failureTs = Date.parse(upgrade.updatedAt);
    const backoffBaseMs = Number.isFinite(failureTs) ? failureTs : nowMs;
    const pausedUntil = new Date(backoffBaseMs + AUTO_UPDATE_FAILURE_BACKOFF_MS).toISOString();
    const lastError = (
      upgrade.lastError ??
      `升级到 ${upgrade.targetVersion} 失败，已自动回退至 ${upgrade.rollbackVersion ?? currentVersion}`
    ).slice(0, 512);
    return updateAutoUpdateRuntimeState(stateDir, (latest) => ({
      ...latest,
      phase: 'failed',
      scheduledApplyAt: null,
      lastAttemptAt: upgrade.updatedAt,
      lastConsumedUpgradeKey: upgradeKey,
      lastError,
      pausedUntil,
      skippedVersions,
      lastKnownLatest:
        upgrade.targetVersion !== currentVersion && latest.lastKnownLatest === upgrade.targetVersion
          ? null
          : latest.lastKnownLatest,
      pendingExtensions: upgrade.targetVersion === currentVersion ? [] : latest.pendingExtensions,
    }));
  }

  if (upgrade.phase === 'completed' && upgrade.targetVersion === currentVersion) {
    return updateAutoUpdateRuntimeState(stateDir, (latest) => ({
      ...latest,
      phase: 'idle',
      scheduledApplyAt: null,
      snoozedUntil: null,
      lastUpgradedAt: upgrade.updatedAt,
      lastUpgradedVersion: upgrade.targetVersion,
      lastConsumedUpgradeKey: upgradeKey,
      lastError: null,
      pausedUntil: null,
      pendingExtensions: [],
      lastKnownLatest: latest.lastKnownLatest === currentVersion ? null : latest.lastKnownLatest,
    }));
  }

  return state;
}
