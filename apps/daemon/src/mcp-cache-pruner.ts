import { existsSync, realpathSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { defaultPierStateDir } from './auto-update-skill-sync.ts';
import { skillPathKey } from './skill-disk.ts';

/** Strict match for per-session hashed `pier_sessions_<8hex>` MCP schema cache directories. */
export const PIER_SESSIONS_HASHED_CACHE_DIR_PATTERN = /^pier_sessions_[0-9a-f]{8}$/;

export const DEFAULT_MCP_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MCP_CACHE_KEEP_LATEST = 32;
export const DEFAULT_MCP_CACHE_MAX_DELETE_PER_RUN = 2_000;
export const DEFAULT_MCP_CACHE_INITIAL_DELAY_MS = 60 * 1000;
export const DEFAULT_MCP_CACHE_INTERVAL_MS = 6 * 60 * 60 * 1000;

const MAX_CHILD_MTIME_PROBES = 64;
const DELETE_YIELD_INTERVAL = 32;

export interface McpSchemaCacheDirResolveOptions {
  stateDir?: string;
  runtimeRoots?: readonly { rootDir: string }[];
  cacheDirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface PruneMcpSchemaCacheOptions extends McpSchemaCacheDirResolveOptions {
  maxAgeMs?: number;
  keepLatest?: number;
  maxDeletePerRun?: number;
  nowMs?: number;
  isShuttingDown?: () => boolean;
}

export interface PruneMcpSchemaCacheResult {
  scannedDirs: number;
  matched: number;
  kept: number;
  removed: number;
  errors: number;
}

export interface McpSchemaCachePrunerHandle {
  cancel(): void;
}

function canonicalDir(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

function isDefaultStateDir(stateDir: string | undefined, env: NodeJS.ProcessEnv): boolean {
  const raw = stateDir?.trim() || env.PIER_STATE_DIR?.trim();
  if (!raw) return true;
  return skillPathKey(canonicalDir(raw)) === skillPathKey(defaultPierStateDir(env));
}

function resolveUserHome(env: NodeJS.ProcessEnv): string {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME)?.trim() || homedir();
}

/**
 * Resolves existing candidate MCP schema cache parent directories.
 * Explicit `cacheDirs` overrides auto-discovery for deterministic tests and custom layouts.
 * Non-default `stateDir` instances never scan the host user's default `~/.gemini/antigravity-cli/mcp`.
 */
export function resolveMcpSchemaCacheDirs(options: McpSchemaCacheDirResolveOptions = {}): string[] {
  const env = options.env ?? process.env;
  const rawCandidates: string[] = [];

  if (options.cacheDirs !== undefined) {
    for (const dir of options.cacheDirs) {
      const trimmed = dir.trim();
      if (trimmed) rawCandidates.push(resolve(trimmed));
    }
  } else {
    const envDirs = env.PIER_MCP_CACHE_DIRS?.trim();
    if (envDirs) {
      for (const entry of envDirs.split(delimiter)) {
        const trimmed = entry.trim();
        if (trimmed && isAbsolute(trimmed)) {
          rawCandidates.push(trimmed);
        }
      }
    }
    for (const root of options.runtimeRoots ?? []) {
      const trimmed = root.rootDir?.trim();
      if (trimmed) rawCandidates.push(join(trimmed, 'mcp'));
    }
    if (isDefaultStateDir(options.stateDir, env)) {
      rawCandidates.push(join(resolveUserHome(env), '.gemini', 'antigravity-cli', 'mcp'));
    }
  }

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const candidate of rawCandidates) {
    if (!existsSync(candidate)) continue;
    let resolvedPath: string;
    try {
      resolvedPath = realpathSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      resolvedPath = resolve(candidate);
    }
    const key = skillPathKey(resolvedPath);
    if (seen.has(key)) continue;
    seen.add(key);
    existing.push(resolvedPath);
  }
  return existing;
}

async function computeEffectiveMtimeMs(
  dirPath: string,
  dirMtimeMs: number,
  staleCutoffMs: number,
): Promise<number> {
  if (dirMtimeMs >= staleCutoffMs) return dirMtimeMs;
  let latest = dirMtimeMs;
  let childNames: string[];
  try {
    childNames = await readdir(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return latest;
    return Number.POSITIVE_INFINITY;
  }
  const probeCount = Math.min(childNames.length, MAX_CHILD_MTIME_PROBES);
  for (let i = 0; i < probeCount; i += 1) {
    try {
      const childStat = await lstat(join(dirPath, childNames[i]!));
      if (childStat.mtimeMs > latest) {
        latest = childStat.mtimeMs;
        if (latest >= staleCutoffMs) return latest;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return Number.POSITIVE_INFINITY;
      }
    }
  }
  return latest;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolvePromise) => {
    setImmediate(resolvePromise);
  });
}

/**
 * Safely reclaims stale `pier_sessions_<8hex>` schema cache subdirectories while
 * strictly preserving:
 * - Any directory not matching `/^pier_sessions_[0-9a-f]{8}$/` (including `pier_sessions`),
 * - Symbolic links and regular files,
 * - The newest `keepLatest` (default 32) matching directories regardless of age,
 * - Any matching directory modified within `maxAgeMs` (default 24h).
 */
export async function pruneStaleMcpSchemaCaches(
  options: PruneMcpSchemaCacheOptions = {},
): Promise<PruneMcpSchemaCacheResult> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_MCP_CACHE_MAX_AGE_MS);
  const keepLatest = Math.max(0, Math.trunc(options.keepLatest ?? DEFAULT_MCP_CACHE_KEEP_LATEST));
  const maxDeletePerRun = Math.max(
    0,
    Math.trunc(options.maxDeletePerRun ?? DEFAULT_MCP_CACHE_MAX_DELETE_PER_RUN),
  );
  const staleCutoffMs = nowMs - maxAgeMs;
  const cacheDirs = resolveMcpSchemaCacheDirs(options);

  let scannedDirs = 0;
  let matched = 0;
  let kept = 0;
  let removed = 0;
  let errors = 0;

  for (const cacheDir of cacheDirs) {
    if (options.isShuttingDown?.()) break;
    let entryNames: string[];
    try {
      entryNames = await readdir(cacheDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors += 1;
      }
      continue;
    }
    scannedDirs += 1;

    const candidates: Array<{ name: string; fullPath: string; effectiveMtimeMs: number }> = [];
    for (const name of entryNames) {
      if (!PIER_SESSIONS_HASHED_CACHE_DIR_PATTERN.test(name)) continue;
      const fullPath = join(cacheDir, name);
      try {
        const st = await lstat(fullPath);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        const effectiveMtimeMs = await computeEffectiveMtimeMs(fullPath, st.mtimeMs, staleCutoffMs);
        candidates.push({ name, fullPath, effectiveMtimeMs });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          errors += 1;
        }
      }
    }

    matched += candidates.length;
    candidates.sort(
      (a, b) => b.effectiveMtimeMs - a.effectiveMtimeMs || a.name.localeCompare(b.name),
    );

    for (let i = 0; i < candidates.length; i += 1) {
      const entry = candidates[i]!;
      const withinRetentionRank = i < keepLatest;
      const withinMaxAge = entry.effectiveMtimeMs >= staleCutoffMs;
      if (withinRetentionRank || withinMaxAge || removed >= maxDeletePerRun) {
        kept += 1;
        continue;
      }
      if (options.isShuttingDown?.()) {
        kept += candidates.length - i;
        break;
      }
      try {
        await rm(entry.fullPath, { recursive: true, force: true });
        removed += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          errors += 1;
          kept += 1;
        }
      }
      if (removed > 0 && removed % DELETE_YIELD_INTERVAL === 0) {
        await yieldToEventLoop();
      }
    }
  }

  return { scannedDirs, matched, kept, removed, errors };
}

export function startMcpSchemaCachePruner(options: {
  stateDir: string;
  runtimeRoots?: () => readonly { rootDir: string }[];
  cacheDirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  initialDelayMs?: number;
  intervalMs?: number;
  maxAgeMs?: number;
  keepLatest?: number;
  maxDeletePerRun?: number;
  isShuttingDown?: () => boolean;
  log?: {
    info?: (obj: Record<string, unknown>, msg: string) => void;
    warn?: (obj: Record<string, unknown>, msg: string) => void;
  };
}): McpSchemaCachePrunerHandle {
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_MCP_CACHE_INITIAL_DELAY_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_MCP_CACHE_INTERVAL_MS;
  let cancelled = false;
  let inFlight = false;

  const runOnce = () => {
    if (cancelled || inFlight || options.isShuttingDown?.()) return;
    inFlight = true;
    void pruneStaleMcpSchemaCaches({
      stateDir: options.stateDir,
      runtimeRoots: options.runtimeRoots?.(),
      cacheDirs: options.cacheDirs,
      env: options.env,
      maxAgeMs: options.maxAgeMs,
      keepLatest: options.keepLatest,
      maxDeletePerRun: options.maxDeletePerRun,
      isShuttingDown: () => cancelled || Boolean(options.isShuttingDown?.()),
    })
      .then(
        (result) => {
          if (result.removed > 0) {
            options.log?.info?.(
              {
                scannedDirs: result.scannedDirs,
                matched: result.matched,
                removed: result.removed,
                kept: result.kept,
                errors: result.errors,
              },
              'pier.mcp_cache.pruned',
            );
          } else if (result.errors > 0) {
            options.log?.warn?.(
              { scannedDirs: result.scannedDirs, errors: result.errors },
              'pier.mcp_cache.prune_partial_errors',
            );
          }
        },
        (error) => {
          options.log?.warn?.(
            { error: error instanceof Error ? error.name : 'unknown' },
            'pier.mcp_cache.prune_failed',
          );
        },
      )
      .finally(() => {
        inFlight = false;
      });
  };

  const initialTimer = setTimeout(runOnce, initialDelayMs);
  initialTimer.unref?.();
  const periodicTimer = setInterval(runOnce, intervalMs);
  periodicTimer.unref?.();

  return {
    cancel() {
      cancelled = true;
      clearTimeout(initialTimer);
      clearInterval(periodicTimer);
    },
  };
}
