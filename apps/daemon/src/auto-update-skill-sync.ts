import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { UpgradeExtensionResult } from './auto-update-extensions.ts';

const execFileAsync = promisify(execFile);

export const AUTO_UPDATE_SKILL_SYNC_TIMEOUT_MS = 15_000;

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
  entryScript: string;
  refreshed: string[];
  removed: string[];
  skippedCount: number;
  timedOut?: boolean;
  error?: string;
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
  skippedCount: number;
} {
  try {
    const parsed = JSON.parse(stdout) as {
      refreshed?: unknown;
      removed?: unknown;
      skipped?: unknown;
    };
    const refreshed = Array.isArray(parsed.refreshed)
      ? parsed.refreshed.filter((item): item is string => typeof item === 'string')
      : [];
    const removed = Array.isArray(parsed.removed)
      ? parsed.removed.filter((item): item is string => typeof item === 'string')
      : [];
    const skippedCount = Array.isArray(parsed.skipped) ? parsed.skipped.length : 0;
    return { refreshed, removed, skippedCount };
  } catch {
    return { refreshed: [], removed: [], skippedCount: 0 };
  }
}

/**
 * Invokes `<targetEntry> skill sync` after a new daemon has been verified
 * healthy and completed its switch. Strictly bounded by timeout + SIGKILL and
 * fully fault-isolated: failures emit `pier.auto_update.skill_sync_failed`
 * without ever failing the upgrade or triggering a rollback.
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
    return {
      ok: true,
      entryScript: options.entryScript,
      refreshed: parsed.refreshed,
      removed: parsed.removed,
      skippedCount: parsed.skippedCount,
    };
  } catch (error) {
    const err = error as {
      message?: string;
      stderr?: string;
      code?: number | string | null;
      killed?: boolean;
      signal?: string | null;
    };
    const timedOut = Boolean(err.killed && (err.signal === 'SIGKILL' || err.signal === 'SIGTERM'));
    const detail = (err.stderr?.trim() || err.message || String(error)).slice(0, 512);
    logWarn('pier.auto_update.skill_sync_failed', {
      entryScript: options.entryScript,
      timedOut,
      ...(err.code !== undefined && err.code !== null && { exitCode: err.code }),
      error: detail,
    });
    return {
      ok: false,
      entryScript: options.entryScript,
      refreshed: [],
      removed: [],
      skippedCount: 0,
      timedOut,
      error: detail,
    };
  }
}
