import { constants, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  readUpgrade,
  versionSchema,
  writePrivateJson,
  type UpgradeState,
} from './upgrade-state.ts';

const manifestSchema = z.strictObject({
  entry: z.string().refine(isAbsolute),
  version: versionSchema,
  items: z.array(
    z.strictObject({
      path: z.string().refine(isAbsolute),
      backup: z.string().regex(/^[a-z][\w.-]*$/),
      existed: z.boolean(),
    }),
  ),
});
const copyOptions = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };

export function cliPackage(entry: string) {
  const root = resolve(dirname(entry), '../../..');
  const pkg = join(root, 'package.json');
  if (entry !== join(root, 'apps/daemon/src/cli.js') || !existsSync(pkg)) return;
  const parsed = z
    .object({ name: z.string(), version: versionSchema })
    .parse(JSON.parse(readFileSync(pkg, 'utf8')));
  if (parsed.name === '@ai-pier/cli') return { root, version: parsed.version };
}

// Copy code before npm can remove it. Never snapshot mutable conversations,
// pairing databases, plugin data or provider credentials outside the manifests.
export async function snapshotUpgrade(
  stateDir: string,
  entry: string,
  version: string,
  bin?: string,
) {
  const temp = await mkdtemp(join(stateDir, '.upgrade-'));
  const snapshot = join(stateDir, 'upgrade-snapshot');
  try {
    const items: z.infer<typeof manifestSchema>['items'] = [];
    async function save(path: string, backup = basename(path)) {
      const existed = existsSync(path);
      if (existed) await cp(path, join(temp, backup), copyOptions);
      items.push({ path, backup, existed });
    }
    const realEntry = realpathSync(entry);
    const pkg = cliPackage(realEntry);
    if (pkg) {
      if (pkg.version !== version)
        throw new Error('运行版本与已安装版本不一致，无法安全创建快照。');
      await save(pkg.root, 'cli');
    } else await save(realEntry, 'entry');
    if (bin && lstatSync(bin).isSymbolicLink()) await save(resolve(bin), 'pier-bin');
    if (process.platform === 'win32' && pkg) {
      const prefix = resolve(pkg.root, '../../..');
      for (const shim of ['pier', 'pier.cmd', 'pier.ps1']) {
        const path = join(prefix, shim);
        if (existsSync(path)) await save(path, shim);
      }
    }
    for (const name of ['runtime-packages', 'plugin-packages', 'provider-extensions'])
      await save(join(stateDir, name));
    for (const [name, path] of Object.entries({
      'plugins.json': process.env.PIER_PLUGINS_CONFIG,
      'runtimes.json': process.env.PIER_RUNTIME_CONFIG,
      'provider-extensions.json': process.env.PIER_PROVIDER_EXTENSIONS,
      'cli-extensions.json': process.env.PIER_CLI_EXTENSIONS,
    }))
      await save(path ?? join(stateDir, name), name);
    writePrivateJson(
      join(temp, 'manifest.json'),
      manifestSchema.parse({ entry: realEntry, version, items }),
    );
    await rm(snapshot, { recursive: true, force: true });
    await rename(temp, snapshot);
    return snapshot;
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

export async function restoreUpgrade(snapshot: string) {
  const manifest = manifestSchema.parse(
    JSON.parse(readFileSync(join(snapshot, 'manifest.json'), 'utf8')),
  );
  for (const { path, backup, existed } of manifest.items) {
    if (!existed) {
      await rm(path, { recursive: true, force: true });
      continue;
    }
    const saved = join(snapshot, backup);
    const directory = lstatSync(saved).isDirectory();
    if (backup === 'entry' && existsSync(path) && readFileSync(path).equals(readFileSync(saved)))
      continue;
    await mkdir(dirname(path), { recursive: true });
    const temp = await mkdtemp(join(dirname(path), '.restore-'));
    try {
      const staged = join(temp, 'staged');
      await cp(saved, staged, copyOptions);
      if (directory && existsSync(path)) await rename(path, join(temp, 'previous'));
      try {
        await rename(staged, path);
      } catch (error) {
        if (existsSync(join(temp, 'previous'))) await rename(join(temp, 'previous'), path);
        throw error;
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  return manifest;
}

export const DEFAULT_UPGRADE_SNAPSHOT_GRACE_MS = 10 * 60 * 1000;
export const DEFAULT_ORPHAN_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const UPGRADE_SNAPSHOT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type UpgradeSnapshotPruneReason =
  | 'missing'
  | 'unreadable_state'
  | 'active_or_failed_upgrade'
  | 'version_mismatch'
  | 'within_grace_period'
  | 'completed_confirmed'
  | 'rolled_back_confirmed'
  | 'orphaned_snapshot';

export interface UpgradeSnapshotPruneOptions {
  currentVersion?: string;
  graceMs?: number;
  orphanMaxAgeMs?: number;
  nowMs?: number;
}

export interface UpgradeSnapshotPruneResult {
  removed: boolean;
  reason: UpgradeSnapshotPruneReason;
}

/**
 * Reclaims `upgrade-snapshot/` once an upgrade or rollback has reached a terminal
 * confirmed state and passed its stability grace window (or when no `upgrade-state.json`
 * exists and the snapshot is older than the orphan window). Never deletes snapshots
 * during active upgrade/rollback phases or failed states.
 */
export async function pruneExpiredUpgradeSnapshot(
  stateDir: string,
  options: UpgradeSnapshotPruneOptions = {},
): Promise<UpgradeSnapshotPruneResult> {
  const snapshotDir = join(stateDir, 'upgrade-snapshot');
  let snapshotMtimeMs: number;
  try {
    snapshotMtimeMs = (await stat(snapshotDir)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { removed: false, reason: 'missing' };
    }
    throw error;
  }

  let state: UpgradeState | undefined;
  try {
    state = readUpgrade(stateDir);
  } catch {
    return { removed: false, reason: 'unreadable_state' };
  }

  const nowMs = options.nowMs ?? Date.now();
  const graceMs = options.graceMs ?? DEFAULT_UPGRADE_SNAPSHOT_GRACE_MS;
  const orphanMaxAgeMs = options.orphanMaxAgeMs ?? DEFAULT_ORPHAN_SNAPSHOT_MAX_AGE_MS;

  if (!state) {
    if (nowMs - snapshotMtimeMs < orphanMaxAgeMs) {
      return { removed: false, reason: 'within_grace_period' };
    }
    await rm(snapshotDir, { recursive: true, force: true });
    return { removed: true, reason: 'orphaned_snapshot' };
  }

  if (state.phase !== 'completed' && state.phase !== 'rolled_back') {
    return { removed: false, reason: 'active_or_failed_upgrade' };
  }

  if (state.phase === 'completed') {
    if (options.currentVersion && state.targetVersion !== options.currentVersion) {
      return { removed: false, reason: 'version_mismatch' };
    }
  } else if (
    options.currentVersion &&
    state.rollbackVersion &&
    state.rollbackVersion !== options.currentVersion
  ) {
    return { removed: false, reason: 'version_mismatch' };
  }

  const updatedAtMs = Date.parse(state.updatedAt);
  if (!Number.isFinite(updatedAtMs) || nowMs - updatedAtMs < graceMs) {
    return { removed: false, reason: 'within_grace_period' };
  }

  await rm(snapshotDir, { recursive: true, force: true });
  return {
    removed: true,
    reason: state.phase === 'completed' ? 'completed_confirmed' : 'rolled_back_confirmed',
  };
}

export interface UpgradeSnapshotPrunerHandle {
  cancel(): void;
}

export function startUpgradeSnapshotPruner(options: {
  stateDir: string;
  currentVersion?: string;
  initialDelayMs?: number;
  intervalMs?: number;
  graceMs?: number;
  isShuttingDown?: () => boolean;
  log?: {
    info?: (obj: Record<string, unknown>, msg: string) => void;
    warn?: (obj: Record<string, unknown>, msg: string) => void;
  };
}): UpgradeSnapshotPrunerHandle {
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_UPGRADE_SNAPSHOT_GRACE_MS;
  const intervalMs = options.intervalMs ?? UPGRADE_SNAPSHOT_PRUNE_INTERVAL_MS;
  let cancelled = false;

  const runOnce = () => {
    if (cancelled || options.isShuttingDown?.()) return;
    void pruneExpiredUpgradeSnapshot(options.stateDir, {
      currentVersion: options.currentVersion,
      graceMs: options.graceMs,
    }).then(
      (result) => {
        if (result.removed) {
          options.log?.info?.({ reason: result.reason }, 'pier.upgrade_snapshot.pruned');
        }
      },
      (error) => {
        options.log?.warn?.(
          { error: error instanceof Error ? error.name : 'unknown' },
          'pier.upgrade_snapshot.prune_failed',
        );
      },
    );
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
