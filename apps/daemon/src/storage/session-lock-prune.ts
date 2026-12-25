import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_STALE_SESSION_LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SESSION_LOCK_INITIAL_PRUNE_DELAY_MS = 30_000;
export const SESSION_LOCK_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

const COMPANION_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export interface SessionLockPruneOptions {
  maxAgeMs?: number;
  nowMs?: number;
}

export interface SessionLockPruneResult {
  scanned: number;
  pruned: number;
  skippedActive: number;
  skippedFresh: number;
}

export interface StaleSessionLockPrunerHandle {
  stop(): void;
}

function isIgnorableUnlinkError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'EBUSY' || code === 'EPERM';
}

function isSqliteBusyError(error: unknown): boolean {
  return error instanceof Error && 'errcode' in error && error.errcode === 5;
}

function safeUnlink(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (isIgnorableUnlinkError(error)) return false;
    throw error;
  }
}

function isPrimaryLockFile(name: string): boolean {
  return name.endsWith('.sqlite');
}

function companionBaseName(name: string): string | undefined {
  for (const suffix of COMPANION_SUFFIXES) {
    const fullSuffix = '.sqlite' + suffix;
    if (name.endsWith(fullSuffix)) {
      return name.slice(0, -suffix.length);
    }
  }
  return undefined;
}

/**
 * Safely prunes idle, stale per-session SQLite lock files in `locks/`.
 *
 * Never unlinks on the hot release path (which would introduce cross-process inode
 * lock races on POSIX). Instead, only files older than `maxAgeMs` (default 24h)
 * are probed with `timeout: 0` + `BEGIN IMMEDIATE` to prove no process currently
 * holds the lock before closing and unlinking the file and its WAL/SHM/journal
 * companions.
 */
export function pruneStaleSessionLocks(
  locksDir: string,
  options: SessionLockPruneOptions = {},
): SessionLockPruneResult {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_SESSION_LOCK_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs = nowMs - maxAgeMs;

  let entries: string[];
  try {
    entries = readdirSync(locksDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { scanned: 0, pruned: 0, skippedActive: 0, skippedFresh: 0 };
    }
    throw error;
  }

  let scanned = 0;
  let pruned = 0;
  let skippedActive = 0;
  let skippedFresh = 0;

  for (const name of entries) {
    if (!isPrimaryLockFile(name)) continue;
    scanned += 1;
    const filePath = join(locksDir, name);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(filePath).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (mtimeMs >= cutoffMs) {
      skippedFresh += 1;
      continue;
    }

    let lock: DatabaseSync | undefined;
    try {
      lock = new DatabaseSync(filePath, { timeout: 0 });
      lock.exec('BEGIN IMMEDIATE');
      const confirmedMtimeMs = statSync(filePath).mtimeMs;
      lock.exec('ROLLBACK');
      lock.close();
      lock = undefined;
      if (confirmedMtimeMs >= cutoffMs) {
        skippedFresh += 1;
        continue;
      }
    } catch (error) {
      if (lock) {
        try {
          lock.close();
        } catch {
          // Best-effort close on contended or vanished lock file.
        }
      }
      if (isSqliteBusyError(error)) {
        skippedActive += 1;
        continue;
      }
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        continue;
      }
      skippedActive += 1;
      continue;
    }

    if (safeUnlink(filePath)) {
      pruned += 1;
      for (const suffix of COMPANION_SUFFIXES) {
        safeUnlink(filePath + suffix);
      }
    }
  }

  // Clean up orphaned companion files (-wal/-shm/-journal) whose primary .sqlite
  // no longer exists and whose mtime is past the stale window.
  for (const name of entries) {
    const baseName = companionBaseName(name);
    if (!baseName) continue;
    if (existsSync(join(locksDir, baseName))) continue;
    const companionPath = join(locksDir, name);
    try {
      if (statSync(companionPath).mtimeMs < cutoffMs) {
        safeUnlink(companionPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  return { scanned, pruned, skippedActive, skippedFresh };
}

/**
 * Starts unref'd background pruning for stale session lock files (30s after startup,
 * then every 6 hours). Call `stop()` on journal shutdown.
 */
export function startStaleSessionLockPruner(
  locksDir: string,
  options?: {
    initialDelayMs?: number;
    intervalMs?: number;
    maxAgeMs?: number;
  },
): StaleSessionLockPrunerHandle {
  const initialDelayMs = options?.initialDelayMs ?? SESSION_LOCK_INITIAL_PRUNE_DELAY_MS;
  const intervalMs = options?.intervalMs ?? SESSION_LOCK_PRUNE_INTERVAL_MS;
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_STALE_SESSION_LOCK_MAX_AGE_MS;
  let stopped = false;

  const runOnce = () => {
    if (stopped) return;
    try {
      const result = pruneStaleSessionLocks(locksDir, { maxAgeMs });
      if (result.pruned > 0) {
        console.warn('pier.locks.prune', JSON.stringify(result));
      }
    } catch (error) {
      console.warn('pier.locks.prune.failed', error instanceof Error ? error.name : 'unknown');
    }
  };

  const initialTimer = setTimeout(runOnce, initialDelayMs);
  initialTimer.unref?.();
  const periodicTimer = setInterval(runOnce, intervalMs);
  periodicTimer.unref?.();

  return {
    stop() {
      stopped = true;
      clearTimeout(initialTimer);
      clearInterval(periodicTimer);
    },
  };
}
