import { existsSync, readdirSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_STALE_SESSION_LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SESSION_LOCK_INITIAL_PRUNE_DELAY_MS = 30_000;
export const SESSION_LOCK_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_SESSION_LOCK_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_SESSION_LOCK_TOUCH_ENTRIES = 4096;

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
 * Bounded, throttled mtime refresher for per-session lock files.
 * Because `BEGIN IMMEDIATE` + `ROLLBACK`/`close()` never writes SQLite pages,
 * active long-lived sessions (>24h) would otherwise keep their creation mtime
 * and look stale to the background pruner.
 */
export class SessionLockToucher {
  private readonly lastTouched = new Map<string, number>();
  private readonly intervalMs: number;
  private readonly maxEntries: number;

  constructor(
    intervalMs = DEFAULT_SESSION_LOCK_TOUCH_INTERVAL_MS,
    maxEntries = MAX_SESSION_LOCK_TOUCH_ENTRIES,
  ) {
    this.intervalMs = intervalMs;
    this.maxEntries = maxEntries;
  }

  touch(lockPath: string, nowMs = Date.now()): boolean {
    const prev = this.lastTouched.get(lockPath);
    if (prev !== undefined && nowMs - prev < this.intervalMs) return false;
    try {
      const now = new Date(nowMs);
      utimesSync(lockPath, now, now);
    } catch (error) {
      if (isIgnorableUnlinkError(error)) return false;
      throw error;
    }
    if (prev !== undefined) {
      this.lastTouched.delete(lockPath);
    } else if (this.lastTouched.size >= this.maxEntries) {
      const oldest = this.lastTouched.keys().next().value;
      if (oldest !== undefined) this.lastTouched.delete(oldest);
    }
    this.lastTouched.set(lockPath, nowMs);
    return true;
  }
}

/**
 * Safely prunes idle, stale per-session SQLite lock files in `locks/`.
 *
 * Never unlinks on the hot release path. Only files older than `maxAgeMs`
 * (default 24h) are probed with `timeout: 0` + `BEGIN IMMEDIATE`. On POSIX,
 * the inode and mtime are re-verified and the file + companions are unlinked
 * while holding the exclusive lock (eliminating cross-process TOCTOU races);
 * on Windows, the handle is closed before unlinking.
 */
export function pruneStaleSessionLocks(
  locksDir: string,
  options: SessionLockPruneOptions = {},
): SessionLockPruneResult {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_SESSION_LOCK_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs = nowMs - maxAgeMs;
  const isPosix = process.platform !== 'win32';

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
    let initialStat: ReturnType<typeof statSync>;
    try {
      initialStat = statSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (initialStat.mtimeMs >= cutoffMs) {
      skippedFresh += 1;
      continue;
    }

    let lock: DatabaseSync | undefined;
    let unlinkedUnderLock = false;
    try {
      lock = new DatabaseSync(filePath, { timeout: 0 });
      lock.exec('BEGIN IMMEDIATE');
      const confirmedStat = statSync(filePath);
      const replacedInode =
        isPosix && (confirmedStat.ino !== initialStat.ino || confirmedStat.dev !== initialStat.dev);
      if (replacedInode || confirmedStat.mtimeMs >= cutoffMs) {
        lock.exec('ROLLBACK');
        lock.close();
        lock = undefined;
        skippedFresh += 1;
        continue;
      }
      if (isPosix) {
        if (safeUnlink(filePath)) {
          unlinkedUnderLock = true;
          pruned += 1;
          for (const suffix of COMPANION_SUFFIXES) {
            safeUnlink(filePath + suffix);
          }
        }
      }
      lock.exec('ROLLBACK');
      lock.close();
      lock = undefined;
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

    if (!isPosix && !unlinkedUnderLock && safeUnlink(filePath)) {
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
