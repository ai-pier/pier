import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { PierPlugin } from '@ai-pier/core/plugin';
import type { UpgradeExtensionResult } from './auto-update-extensions.ts';
import { skillFiles, type SkillSyncError } from './cli-skill-files.ts';
import { skillPathKey } from './skill-disk.ts';
import { readUpgrade, type UpgradeState } from './upgrade-state.ts';

const execFileAsync = promisify(execFile);

export const AUTO_UPDATE_SKILL_SYNC_TIMEOUT_MS = 15_000;
const STARTUP_VERIFY_POLL_INTERVAL_MS = 1_000;
const STARTUP_VERIFY_MAX_POLLS = 10;

export interface SkillSyncExecOptions {
  env: NodeJS.ProcessEnv;
  timeout: number;
  killSignal: NodeJS.Signals;
  windowsHide: boolean;
  maxBuffer: number;
}

export type SkillSyncExecLike = (
  file: string,
  args: readonly string[],
  options: SkillSyncExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface SyncAgentSkillsOptions {
  entryScript: string;
  stateDir: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  execImpl?: SkillSyncExecLike;
  logWarn?: (event: string, fields: Record<string, unknown>) => void;
}

export interface PostUpgradeSkillSyncResult {
  ok: boolean;
  partial: boolean;
  entryScript: string;
  refreshed: string[];
  removed: string[];
  unchanged: string[];
  skippedCount: number;
  errors: SkillSyncError[];
  timedOut?: boolean;
  error?: string;
}

export interface StartupSkillSyncLogger {
  info?(fields: Record<string, unknown>, message: string): void;
  warn?(fields: Record<string, unknown>, message: string): void;
}

export interface ReconcileStartupSkillsOptions {
  cliVersion: string;
  plugins: readonly PierPlugin[];
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  log?: StartupSkillSyncLogger;
}

export interface StartupSkillSyncPolicy {
  shouldSync: boolean;
  includeHomeTargets: boolean;
  reason?: 'disabled' | 'non_default_state_dir';
}

function canonicalStateDir(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

function parseBooleanFlag(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

/**
 * Resolves the default Pier state directory matching `@ai-pier/core/local`
 * (`$XDG_STATE_HOME/ai-pier` or `~/.local/state/ai-pier`), honoring `env.HOME`
 * / `env.USERPROFILE` when explicitly passed.
 */
export function defaultPierStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME)?.trim() || homedir();
  const xdg = env.XDG_STATE_HOME?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, '.local', 'state');
  return canonicalStateDir(join(base, 'ai-pier'));
}

/**
 * Determines whether daemon startup auto-sync may write to user global Skill
 * roots (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`).
 *
 * Non-default `PIER_STATE_DIR` instances (sandboxes, tests, staging/isolated
 * hubs) must never clobber the host user's global Skills during daemon startup;
 * they only sync explicit `PIER_SKILL_ROOTS` if configured, while manual
 * `pier skill sync` / `pier skill install` continue to work normally.
 */
export function resolveStartupSkillSyncPolicy(input: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}): StartupSkillSyncPolicy {
  const env = input.env ?? process.env;
  if (parseBooleanFlag(env.PIER_DISABLE_AUTO_SKILL_SYNC)) {
    return { shouldSync: false, includeHomeTargets: false, reason: 'disabled' };
  }
  const defaultDir = defaultPierStateDir(env);
  const rawStateDir = input.stateDir?.trim() || env.PIER_STATE_DIR?.trim();
  if (!rawStateDir) {
    return { shouldSync: true, includeHomeTargets: true };
  }
  const effectiveDir = canonicalStateDir(rawStateDir);
  if (skillPathKey(effectiveDir) === skillPathKey(defaultDir)) {
    return { shouldSync: true, includeHomeTargets: true };
  }
  if (env.PIER_SKILL_ROOTS?.trim()) {
    return { shouldSync: true, includeHomeTargets: false, reason: 'non_default_state_dir' };
  }
  return { shouldSync: false, includeHomeTargets: false, reason: 'non_default_state_dir' };
}

export interface StartupSkillSyncResult {
  ok: boolean;
  partial: boolean;
  refreshed: string[];
  removed: string[];
  unchanged: string[];
  skippedCount: number;
  errors: SkillSyncError[];
  error?: string;
}

export interface ScheduleStartupSkillSyncOptions extends ReconcileStartupSkillsOptions {
  stateDir: string;
  pluginLoadFailureCount?: number;
  isShuttingDown?: () => boolean;
  readUpgradeFn?: (stateDir: string) => UpgradeState | undefined;
  reconcileFn?: typeof reconcileStartupAgentSkills;
  verifyPollIntervalMs?: number;
  maxVerifyPolls?: number;
}

export interface StartupSkillSyncHandle {
  cancel(): void;
  done: Promise<StartupSkillSyncResult | null>;
}

/**
 * Triggers post-upgrade Agent Skills sync only when the CLI itself or at least
 * one plugin was actually upgraded. Pure runtime or provider-extension updates
 * do not ship Agent Skills and skip redundant disk writes.
 */
export function shouldSyncSkillsAfterAutoUpdate(input: {
  cliUpgraded: boolean;
  extensionResults: readonly Pick<UpgradeExtensionResult, 'kind' | 'upgraded'>[];
}): boolean {
  return (
    input.cliUpgraded ||
    input.extensionResults.some((item) => item.kind === 'plugin' && item.upgraded)
  );
}

function defaultExecSkillSync(
  file: string,
  args: readonly string[],
  options: SkillSyncExecOptions,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], {
    env: options.env,
    timeout: options.timeout,
    killSignal: options.killSignal,
    windowsHide: options.windowsHide,
    maxBuffer: options.maxBuffer,
    encoding: 'utf8',
  });
}

function parseSkillSyncOutput(stdout: string): {
  refreshed: string[];
  removed: string[];
  unchanged: string[];
  skippedCount: number;
  errors: SkillSyncError[];
} {
  try {
    const parsed = JSON.parse(stdout) as {
      refreshed?: unknown;
      removed?: unknown;
      unchanged?: unknown;
      skipped?: unknown;
      errors?: unknown;
    };
    const refreshed = Array.isArray(parsed.refreshed)
      ? parsed.refreshed.filter((item): item is string => typeof item === 'string')
      : [];
    const removed = Array.isArray(parsed.removed)
      ? parsed.removed.filter((item): item is string => typeof item === 'string')
      : [];
    const unchanged = Array.isArray(parsed.unchanged)
      ? parsed.unchanged.filter((item): item is string => typeof item === 'string')
      : [];
    const skippedCount = Array.isArray(parsed.skipped) ? parsed.skipped.length : 0;
    const errors: SkillSyncError[] = Array.isArray(parsed.errors)
      ? parsed.errors.filter(
          (item): item is SkillSyncError =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as SkillSyncError).target === 'string' &&
            typeof (item as SkillSyncError).path === 'string' &&
            typeof (item as SkillSyncError).error === 'string',
        )
      : [];
    return { refreshed, removed, unchanged, skippedCount, errors };
  } catch {
    return { refreshed: [], removed: [], unchanged: [], skippedCount: 0, errors: [] };
  }
}

/**
 * General-purpose subprocess Skill sync helper retained for CLI and tooling
 * callers. Invokes `<targetEntry> skill sync` with a bounded timeout, preserves
 * any succeeded `refreshed`/`removed` paths on partial failure (e.g. one
 * read-only host root), and emits `pier.auto_update.skill_sync_failed` without
 * throwing.
 */
export async function syncAgentSkillsAfterUpgrade(
  options: SyncAgentSkillsOptions,
): Promise<PostUpgradeSkillSyncResult> {
  const timeoutMs = options.timeoutMs ?? AUTO_UPDATE_SKILL_SYNC_TIMEOUT_MS;
  const execImpl = options.execImpl ?? defaultExecSkillSync;
  const logWarn =
    options.logWarn ?? ((event, fields) => console.warn(event, JSON.stringify(fields)));
  const childEnv: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    PIER_STATE_DIR: options.stateDir,
    ...(options.port !== undefined && { PIER_PORT: String(options.port) }),
  };

  try {
    const { stdout } = await execImpl(process.execPath, [options.entryScript, 'skill', 'sync'], {
      env: childEnv,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed = parseSkillSyncOutput(stdout);
    const hasErrors = parsed.errors.length > 0;
    const partial = hasErrors && (parsed.refreshed.length > 0 || parsed.removed.length > 0);
    return {
      ok: !hasErrors,
      partial,
      entryScript: options.entryScript,
      refreshed: parsed.refreshed,
      removed: parsed.removed,
      unchanged: parsed.unchanged,
      skippedCount: parsed.skippedCount,
      errors: parsed.errors,
    };
  } catch (error) {
    const err = error as {
      message?: string;
      stdout?: string;
      stderr?: string;
      code?: number | string | null;
      killed?: boolean;
      signal?: string | null;
    };
    const parsed = parseSkillSyncOutput(typeof err.stdout === 'string' ? err.stdout : '');
    const partial = parsed.refreshed.length > 0 || parsed.removed.length > 0;
    const timedOut = Boolean(err.killed && (err.signal === 'SIGKILL' || err.signal === 'SIGTERM'));
    const detail = (err.stderr?.trim() || err.message || String(error)).slice(0, 512);
    logWarn('pier.auto_update.skill_sync_failed', {
      entryScript: options.entryScript,
      partial,
      refreshedCount: parsed.refreshed.length,
      removedCount: parsed.removed.length,
      errorCount: parsed.errors.length,
      timedOut,
      ...(err.code !== undefined && err.code !== null && { exitCode: err.code }),
      error: detail,
    });
    return {
      ok: false,
      partial,
      entryScript: options.entryScript,
      refreshed: parsed.refreshed,
      removed: parsed.removed,
      unchanged: parsed.unchanged,
      skippedCount: parsed.skippedCount,
      errors: parsed.errors,
      timedOut,
      error: detail,
    };
  }
}

/**
 * Single-source-of-truth in-process startup reconciliation: refreshes already-installed
 * core `ai-pier/SKILL.md` and detected-host managed plugin skills only when drifted,
 * performs zero disk writes when already up to date, never creates absent host roots,
 * never touches unmanaged user skills, and never throws.
 */
export async function reconcileStartupAgentSkills(
  options: ReconcileStartupSkillsOptions,
): Promise<StartupSkillSyncResult> {
  try {
    const policy = resolveStartupSkillSyncPolicy({
      stateDir: options.stateDir,
      env: options.env,
    });
    if (!policy.shouldSync) {
      return {
        ok: true,
        partial: false,
        refreshed: [],
        removed: [],
        unchanged: [],
        skippedCount: 0,
        errors: [],
      };
    }
    const tools = skillFiles({ cliVersion: options.cliVersion, plugins: [...options.plugins] });
    const synced = await tools.syncInstalledSkills(options.plugins, {
      env: options.env,
      onlyIfChanged: true,
      includeHomeTargets: policy.includeHomeTargets,
    });
    const hasErrors = synced.errors.length > 0;
    const partial = hasErrors && (synced.refreshed.length > 0 || synced.removed.length > 0);
    if (hasErrors) {
      options.log?.warn?.(
        {
          partial,
          refreshedCount: synced.refreshed.length,
          removedCount: synced.removed.length,
          errors: synced.errors,
        },
        'pier.startup.skill_sync_failed',
      );
    } else if (synced.refreshed.length > 0 || synced.removed.length > 0) {
      options.log?.info?.(
        {
          refreshedCount: synced.refreshed.length,
          removedCount: synced.removed.length,
          unchangedCount: synced.unchanged.length,
        },
        'pier.startup.skill_sync_completed',
      );
    }
    return {
      ok: !hasErrors,
      partial,
      refreshed: synced.refreshed,
      removed: synced.removed,
      unchanged: synced.unchanged,
      skippedCount: synced.skipped.length,
      errors: synced.errors,
    };
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 512);
    options.log?.warn?.({ error: detail }, 'pier.startup.skill_sync_failed');
    return {
      ok: false,
      partial: false,
      refreshed: [],
      removed: [],
      unchanged: [],
      skippedCount: 0,
      errors: [],
      error: detail,
    };
  }
}

function readUpgradeSafe(
  readUpgradeFn: (stateDir: string) => UpgradeState | undefined,
  stateDir: string,
): UpgradeState | undefined {
  try {
    return readUpgradeFn(stateDir);
  } catch {
    return undefined;
  }
}

/**
 * Schedules non-blocking startup Agent Skills reconciliation strictly AFTER the
 * real daemon has started listening. If booting inside an active guarded upgrade
 * (`restarting` / `verifying`), defers until the upgrade transitions to `completed`
 * so a failed candidate that rolls back never pollutes disk skills.
 */
export function scheduleStartupAgentSkillSync(
  options: ScheduleStartupSkillSyncOptions,
): StartupSkillSyncHandle {
  const isShuttingDown = options.isShuttingDown ?? (() => false);
  const readUpgradeFn = options.readUpgradeFn ?? readUpgrade;
  const reconcileFn = options.reconcileFn ?? reconcileStartupAgentSkills;
  const pollIntervalMs = options.verifyPollIntervalMs ?? STARTUP_VERIFY_POLL_INTERVAL_MS;
  const maxPolls = options.maxVerifyPolls ?? STARTUP_VERIFY_MAX_POLLS;

  const policy = resolveStartupSkillSyncPolicy({
    stateDir: options.stateDir,
    env: options.env,
  });
  if (!policy.shouldSync) {
    return {
      cancel() {},
      done: Promise.resolve(null),
    };
  }

  let cancelled = false;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingImmediate: ReturnType<typeof setImmediate> | undefined;
  let resolveWait: (() => void) | undefined;
  let resolveDone: ((value: StartupSkillSyncResult | null) => void) | undefined;

  const finishDone = (value: StartupSkillSyncResult | null) => {
    const settle = resolveDone;
    resolveDone = undefined;
    settle?.(value);
  };

  const cancel = () => {
    cancelled = true;
    if (pendingImmediate !== undefined) {
      clearImmediate(pendingImmediate);
      pendingImmediate = undefined;
      finishDone(null);
    }
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
    resolveWait?.();
    resolveWait = undefined;
  };

  const waitStep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (cancelled || isShuttingDown()) {
        resolve();
        return;
      }
      resolveWait = resolve;
      pendingTimer = setTimeout(() => {
        pendingTimer = undefined;
        resolveWait = undefined;
        resolve();
      }, ms);
      pendingTimer.unref();
    });

  const done = new Promise<StartupSkillSyncResult | null>((resolve) => {
    resolveDone = resolve;
    pendingImmediate = setImmediate(() => {
      pendingImmediate = undefined;
      void (async () => {
        if (cancelled || isShuttingDown()) return null;

        let upgrade = readUpgradeSafe(readUpgradeFn, options.stateDir);
        const isActiveUpgrade = (state: UpgradeState | undefined) =>
          state?.kind === 'upgrade' &&
          (state.phase === 'restarting' || state.phase === 'verifying');
        const startedDuringActiveUpgrade = isActiveUpgrade(upgrade);

        if (startedDuringActiveUpgrade) {
          // A candidate with plugin load failures will be rejected and rolled back by upgrade-guard.
          if ((options.pluginLoadFailureCount ?? 0) > 0) return null;
          for (let attempt = 0; attempt < maxPolls; attempt++) {
            await waitStep(pollIntervalMs);
            if (cancelled || isShuttingDown()) return null;
            upgrade = readUpgradeSafe(readUpgradeFn, options.stateDir);
            if (!isActiveUpgrade(upgrade)) break;
          }
          if (upgrade?.phase !== 'completed') return null;
        }

        if (cancelled || isShuttingDown()) return null;
        if (upgrade?.kind === 'upgrade' && upgrade.phase === 'rolling_back') {
          return null;
        }

        return reconcileFn({
          cliVersion: options.cliVersion,
          plugins: options.plugins,
          stateDir: options.stateDir,
          env: options.env,
          log: options.log,
        });
      })().then(finishDone, () => finishDone(null));
    });
  });

  return { cancel, done };
}
