// Environment hygiene for the detached background daemon.
//
// `pier connect` / `pier upgrade` spawn `pier serve` from the interactive
// shell. When that shell is itself a parent agent (Claude Code / Relay style),
// it injects session-scoped variables that describe the *parent* conversation
// and a `CLAUDE_CONFIG_DIR` pointing at the parent agent's own profile. A
// long-lived daemon must not inherit the former, and the latter must not alias
// the config directory of another runtime already registered in runtimes.json
// (two bindings sharing one source make PierService throw `duplicate source`).
//
// A non-empty parent session marker is the signal that CLAUDE_CONFIG_DIR was
// injected by the parent agent session itself, so it is removed together with
// the markers even when that runtime declares no explicit `options.profile`
// and no ambient home variable. In a plain terminal (no markers), a user who
// deliberately points CLAUDE_CONFIG_DIR at an independent Claude profile keeps
// it unless it collides with another registered runtime's claimed home; then
// only the colliding selector is removed and the built-in runtime falls back to
// its own PIER_CLAUDE_HOME / ~/.claude default.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/** Parent CLI session markers that are meaningless to a background daemon. */
export const parentSessionEnvKeys = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
] as const;

/** Claude-family selectors are never treated as a *different* runtime's home. */
const sameFamilyHomeKeys = new Set(['CLAUDE_CONFIG_DIR', 'PIER_CLAUDE_HOME']);

/** Generic XDG roots and HOME are shared roots, not a runtime source directory. */
const sharedRootKeys = new Set([
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
]);

function isRuntimeHomeKey(key: string): boolean {
  return /(?:^|_)(?:HOME|CONFIG_DIR|CONFIG_HOME|PROFILE)$/.test(key);
}

/**
 * Canonical absolute directory matching the runtime adapters' `sourcePath`
 * rule: an existing path is realpath'd; a missing path is merely resolved.
 * Relative paths are resolved against the current working directory.
 */
export function canonicalConfigDir(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const absolute = isAbsolute(trimmed) ? trimmed : resolve(trimmed);
  return existsSync(absolute) ? realpathSync(absolute) : resolve(absolute);
}

interface ManifestEntryLike {
  options?: { profile?: unknown } | null;
}

/** Extract explicit profile directories declared by runtimes.json entries. */
export function manifestProfileDirs(entries: readonly unknown[]): string[] {
  const dirs: string[] = [];
  for (const entry of entries) {
    const profile = (entry as ManifestEntryLike | null)?.options?.profile;
    if (typeof profile === 'string') {
      const canonical = canonicalConfigDir(profile);
      if (canonical) dirs.push(canonical);
    }
  }
  return dirs;
}

/**
 * Directories claimed by other runtimes as config/home sources. Explicit
 * `options.profile` values come from the manifest; co-located agent home
 * variables (e.g. `RELAY_CONFIG_DIR`, `CODEX_HOME`) cover runtimes whose
 * default home is inferred from the environment without an explicit profile.
 * The current process environment is read, never a request header.
 */
export function claimedRuntimeDirs(
  env: NodeJS.ProcessEnv,
  manifestEntries: readonly unknown[],
): string[] {
  const claimed = new Set<string>(manifestProfileDirs(manifestEntries));
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || !value) continue;
    if (sameFamilyHomeKeys.has(key) || sharedRootKeys.has(key)) continue;
    if (!isRuntimeHomeKey(key)) continue;
    const canonical = canonicalConfigDir(value);
    if (canonical) claimed.add(canonical);
  }
  return [...claimed];
}

export interface SanitizeDaemonEnvOptions {
  /** Additional directories explicitly claimed by registered runtimes. */
  claimedDirs?: readonly string[];
  /** Scan ambient *_HOME/*_CONFIG_DIR variables for co-located runtime homes. */
  scanAmbientHomes?: boolean;
}

/**
 * Return the environment a detached daemon should start with. Pure: does not
 * touch the process environment or the filesystem beyond canonicalising
 * supplied paths (which only stats them).
 */
export function sanitizeDaemonEnv(
  parentEnv: NodeJS.ProcessEnv,
  options: SanitizeDaemonEnvOptions = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value !== undefined) env[key] = value;
  }

  // Detect a parent agent session from the raw parent environment before the
  // markers are deleted. Any non-empty marker means the shell was launched
  // inside a parent CLI, so its injected CLAUDE_CONFIG_DIR is session context.
  const parentSessionActive = parentSessionEnvKeys.some((key) => {
    const value = parentEnv[key];
    return typeof value === 'string' && value.trim() !== '';
  });

  for (const key of parentSessionEnvKeys) delete env[key];
  delete env.PIER_LOG_FILE;

  const claudeDir = env.CLAUDE_CONFIG_DIR;
  if (claudeDir) {
    if (parentSessionActive) {
      // Parent-injected selector: remove unconditionally so it cannot alias a
      // co-located runtime whose manifest entry omits options.profile. The
      // claimed-dir collision check below remains as the plain-terminal path
      // and a second line of defence.
      delete env.CLAUDE_CONFIG_DIR;
    } else {
      const target = canonicalConfigDir(claudeDir);
      const claimed = new Set<string>();
      for (const dir of options.claimedDirs ?? []) {
        const canonical = canonicalConfigDir(dir);
        if (canonical) claimed.add(canonical);
      }
      if (options.scanAmbientHomes !== false) {
        for (const [key, value] of Object.entries(env)) {
          if (key === 'CLAUDE_CONFIG_DIR' || sameFamilyHomeKeys.has(key) || sharedRootKeys.has(key))
            continue;
          if (typeof value !== 'string' || !value || !isRuntimeHomeKey(key)) continue;
          const canonical = canonicalConfigDir(value);
          if (canonical) claimed.add(canonical);
        }
      }
      if (target && claimed.has(target)) delete env.CLAUDE_CONFIG_DIR;
    }
  }
  return env;
}

/** Resolve the runtimes.json path the daemon will actually parse. */
export function runtimeConfigPathForState(stateDir: string, env: NodeJS.ProcessEnv): string {
  const configured = env.PIER_RUNTIME_CONFIG;
  if (!configured) return resolve(stateDir, 'runtimes.json');
  return isAbsolute(configured) ? configured : resolve(configured);
}

/**
 * Read runtimes.json for collision analysis. A missing or syntactically
 * corrupt manifest yields no explicit dirs here: `daemon-handoff` sanitizes
 * env before interrupted-upgrade rollback restores a torn `runtimes.json`, and
 * `pier serve` remains the single authoritative validator of `runtimes.json`.
 */
export function readManifestEntriesForEnv(stateDir: string, env: NodeJS.ProcessEnv): unknown[] {
  const file = runtimeConfigPathForState(stateDir, env);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

/** Convenience wrapper: sanitize the full parent environment for one launch. */
export function buildDaemonLaunchEnv(
  parentEnv: NodeJS.ProcessEnv,
  stateDir: string,
): Record<string, string> {
  const manifestEntries = readManifestEntriesForEnv(stateDir, parentEnv);
  return sanitizeDaemonEnv(parentEnv, { claimedDirs: manifestProfileDirs(manifestEntries) });
}
