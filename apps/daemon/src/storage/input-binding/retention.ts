import type { DatabaseSync } from 'node:sqlite';
import { advisoryLockKey } from '../postgres-schema.ts';
import type { PgRunner } from '../postgres.ts';
import { deleteControlledAssetFile } from './assets.ts';
import type { PostgresInputBindingTableNames } from './postgres-migration.ts';
import type {
  DaemonInputBindingStore,
  InputBindingRetentionOptions,
  InputBindingRetentionResult,
} from './types.ts';

export const DEFAULT_INPUT_BINDING_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_ORPHAN_INPUT_BINDING_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_INPUT_BINDING_ROWS = 10_000;
export const DEFAULT_CONTROLLED_ASSET_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_CONTROLLED_ASSET_ROWS = 4_096;
export const DEFAULT_MAX_CONTROLLED_ASSET_TOTAL_BYTES = 512 * 1024 * 1024;
export const DEFAULT_RETENTION_MAX_DELETES_PER_RUN = 512;
export const DEFAULT_INPUT_BINDING_MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;
export const INPUT_BINDING_INITIAL_MAINTENANCE_DELAY_MS = 60_000;
export const INPUT_BINDING_SCHEDULER_INTERVAL_MS = 30 * 60 * 1000;
const STAGING_GRACE_MAX_MS = 60_000;

export interface ResolvedInputBindingRetentionConfig {
  nowMs: number;
  bindingCutoffIso: string;
  orphanCutoffIso: string;
  assetCutoffIso: string;
  stagingGraceCutoffIso: string;
  maxBindingRows: number;
  maxAssetRows: number;
  maxTotalAssetBytes: number;
  maxDeletesPerRun: number;
}

export function resolveInputBindingRetentionConfig(
  options: InputBindingRetentionOptions = {},
): ResolvedInputBindingRetentionConfig {
  const nowMs = options.nowMs ?? Date.now();
  const bindingRetentionMs = Math.max(
    0,
    options.bindingRetentionMs ?? DEFAULT_INPUT_BINDING_RETENTION_MS,
  );
  const orphanRetentionMs = Math.max(
    bindingRetentionMs,
    options.orphanBindingRetentionMs ?? DEFAULT_ORPHAN_INPUT_BINDING_RETENTION_MS,
  );
  const assetRetentionMs = Math.max(
    0,
    options.assetRetentionMs ?? DEFAULT_CONTROLLED_ASSET_RETENTION_MS,
  );
  const stagingGraceMs = Math.min(STAGING_GRACE_MAX_MS, assetRetentionMs);
  return {
    nowMs,
    bindingCutoffIso: new Date(nowMs - bindingRetentionMs).toISOString(),
    orphanCutoffIso: new Date(nowMs - orphanRetentionMs).toISOString(),
    assetCutoffIso: new Date(nowMs - assetRetentionMs).toISOString(),
    stagingGraceCutoffIso: new Date(nowMs - stagingGraceMs).toISOString(),
    maxBindingRows: Math.max(
      0,
      Math.trunc(options.maxBindingRows ?? DEFAULT_MAX_INPUT_BINDING_ROWS),
    ),
    maxAssetRows: Math.max(
      0,
      Math.trunc(options.maxAssetRows ?? DEFAULT_MAX_CONTROLLED_ASSET_ROWS),
    ),
    maxTotalAssetBytes: Math.max(
      0,
      Math.trunc(options.maxTotalAssetBytes ?? DEFAULT_MAX_CONTROLLED_ASSET_TOTAL_BYTES),
    ),
    maxDeletesPerRun: Math.max(
      1,
      Math.trunc(options.maxDeletesPerRun ?? DEFAULT_RETENTION_MAX_DELETES_PER_RUN),
    ),
  };
}

interface AssetCandidateRow {
  session_id: string;
  asset_id: string;
  relative_location: string;
  byte_length: number;
  updated_at: string;
}

function selectAssetVictims(
  eligibleOldestFirst: readonly AssetCandidateRow[],
  totalRows: number,
  totalBytes: number,
  cfg: ResolvedInputBindingRetentionConfig,
): AssetCandidateRow[] {
  const victims: AssetCandidateRow[] = [];
  let remainingRows = totalRows;
  let remainingBytes = totalBytes;
  for (const row of eligibleOldestFirst) {
    if (victims.length >= cfg.maxDeletesPerRun) break;
    const expired = row.updated_at <= cfg.assetCutoffIso;
    const overRows = remainingRows > cfg.maxAssetRows;
    const overBytes = remainingBytes > cfg.maxTotalAssetBytes;
    if (!expired && !overRows && !overBytes) break;
    victims.push(row);
    remainingRows -= 1;
    remainingBytes -= Math.max(0, row.byte_length);
  }
  return victims;
}

/**
 * Bounded retention & expired-alias sweep for SQLite `input_bindings`,
 * `controlled_assets`, and `controlled_asset_aliases`.
 * Preserves active in-flight operations while bounding row count, age, and disk usage.
 */
export function pruneSqliteInputBindingRetention(
  db: DatabaseSync,
  stateDir: string,
  transaction: <T>(work: () => T) => T,
  options: InputBindingRetentionOptions = {},
): InputBindingRetentionResult {
  const cfg = resolveInputBindingRetentionConfig(options);
  let prunedAliases = 0;
  let prunedBindings = 0;
  let prunedAssets = 0;
  const removedLocations: string[] = [];

  transaction(() => {
    prunedAliases = Number(
      db.prepare('DELETE FROM controlled_asset_aliases WHERE expires_at <= ?').run(cfg.nowMs)
        .changes ?? 0,
    );

    const totals = db
      .prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_length), 0) AS bytes FROM controlled_assets',
      )
      .get() as { cnt?: number; bytes?: number } | undefined;
    const totalAssetRows = Number(totals?.cnt ?? 0);
    const totalAssetBytes = Number(totals?.bytes ?? 0);

    if (totalAssetRows > 0) {
      const candidates = db
        .prepare(
          `SELECT a.session_id, a.asset_id, a.relative_location, a.byte_length, a.updated_at
             FROM controlled_assets a
            WHERE NOT EXISTS (
              SELECT 1 FROM input_bindings b
               WHERE b.operation_id = a.operation_id
                 AND b.state IN ('staged', 'submitted', 'queued', 'accepted')
                 AND b.updated_at > ?
            )
              AND (
                a.updated_at <= ?
                OR EXISTS (SELECT 1 FROM input_bindings b WHERE b.operation_id = a.operation_id)
              )
            ORDER BY a.updated_at ASC, a.asset_id ASC
            LIMIT ?`,
        )
        .all(cfg.orphanCutoffIso, cfg.stagingGraceCutoffIso, cfg.maxDeletesPerRun) as Array<{
        session_id: string;
        asset_id: string;
        relative_location: string;
        byte_length: number;
        updated_at: string;
      }>;

      const victims = selectAssetVictims(
        candidates.map((row) => ({
          session_id: String(row.session_id),
          asset_id: String(row.asset_id),
          relative_location: String(row.relative_location),
          byte_length: Number(row.byte_length ?? 0),
          updated_at: String(row.updated_at),
        })),
        totalAssetRows,
        totalAssetBytes,
        cfg,
      );

      if (victims.length > 0) {
        const delAsset = db.prepare(
          'DELETE FROM controlled_assets WHERE session_id = ? AND asset_id = ?',
        );
        const delAlias = db.prepare(
          'DELETE FROM controlled_asset_aliases WHERE session_id = ? AND asset_id = ?',
        );
        const checkRef = db.prepare(
          'SELECT 1 FROM controlled_assets WHERE relative_location = ? LIMIT 1',
        );
        const candidateLocations = new Set<string>();
        for (const victim of victims) {
          const res = delAsset.run(victim.session_id, victim.asset_id);
          if (Number(res.changes ?? 0) > 0) {
            prunedAssets += 1;
            delAlias.run(victim.session_id, victim.asset_id);
            candidateLocations.add(victim.relative_location);
          }
        }
        for (const loc of candidateLocations) {
          if (!checkRef.get(loc)) removedLocations.push(loc);
        }
      }
    }

    const totalBindingsRow = db.prepare('SELECT COUNT(*) AS cnt FROM input_bindings').get() as
      | { cnt?: number }
      | undefined;
    const totalBindings = Number(totalBindingsRow?.cnt ?? 0);
    if (totalBindings > 0) {
      const bindingCandidates = db
        .prepare(
          `SELECT operation_id, ordinal, state, updated_at
             FROM input_bindings
            WHERE (state IN ('bound', 'nativeReady', 'failed', 'cancelled'))
               OR updated_at <= ?
            ORDER BY updated_at ASC, operation_id ASC, ordinal ASC
            LIMIT ?`,
        )
        .all(cfg.orphanCutoffIso, cfg.maxDeletesPerRun) as Array<{
        operation_id: string;
        ordinal: number;
        state: string;
        updated_at: string;
      }>;
      const delBinding = db.prepare(
        'DELETE FROM input_bindings WHERE operation_id = ? AND ordinal = ?',
      );
      let remainingBindings = totalBindings;
      for (const row of bindingCandidates) {
        if (prunedBindings >= cfg.maxDeletesPerRun) break;
        const isSettled =
          row.state === 'bound' ||
          row.state === 'nativeReady' ||
          row.state === 'failed' ||
          row.state === 'cancelled';
        const expired = isSettled
          ? row.updated_at <= cfg.bindingCutoffIso
          : row.updated_at <= cfg.orphanCutoffIso;
        const overCap = isSettled && remainingBindings > cfg.maxBindingRows;
        if (!expired && !overCap) break;
        const res = delBinding.run(row.operation_id, row.ordinal);
        if (Number(res.changes ?? 0) > 0) {
          prunedBindings += 1;
          remainingBindings -= 1;
        }
      }
    }
  });

  for (const loc of removedLocations) {
    deleteControlledAssetFile(stateDir, loc);
  }
  return {
    prunedAliases,
    prunedBindings,
    prunedAssets,
    deletedAssetFiles: removedLocations.length,
  };
}

/**
 * Bounded retention & expired-alias sweep for PostgreSQL `pier_input_bindings`,
 * `pier_controlled_assets`, and `pier_controlled_asset_aliases`.
 * Uses a non-blocking `pg_try_advisory_xact_lock` so multi-replica sweeps never contend.
 */
export async function prunePostgresInputBindingRetention(
  runner: PgRunner,
  tables: PostgresInputBindingTableNames,
  stateDir: string,
  options: InputBindingRetentionOptions = {},
): Promise<InputBindingRetentionResult> {
  const cfg = resolveInputBindingRetentionConfig(options);
  let prunedAliases = 0;
  let prunedBindings = 0;
  let prunedAssets = 0;
  const removedLocations: string[] = [];
  const lockKey = advisoryLockKey('ai-pier:input-binding-retention', tables.schema);

  await runner.transaction(async (tx) => {
    const lockRes = await tx.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked',
      [lockKey],
    );
    if (lockRes.rows[0]?.locked !== true) return;

    const aliasRes = await tx.query(`DELETE FROM ${tables.aliases} WHERE expires_at <= $1`, [
      cfg.nowMs,
    ]);
    prunedAliases = aliasRes.rowCount ?? 0;

    const totalsRes = await tx.query<{ cnt: number | string; bytes: number | string }>(
      `SELECT COUNT(*)::bigint AS cnt, COALESCE(SUM(byte_length), 0)::bigint AS bytes
         FROM ${tables.assets}`,
    );
    const totalAssetRows = Number(totalsRes.rows[0]?.cnt ?? 0);
    const totalAssetBytes = Number(totalsRes.rows[0]?.bytes ?? 0);

    if (totalAssetRows > 0) {
      const candidatesRes = await tx.query<{
        session_id: string;
        asset_id: string;
        relative_location: string;
        byte_length: number | string;
        updated_at: string;
      }>(
        `SELECT a.session_id, a.asset_id, a.relative_location, a.byte_length, a.updated_at
           FROM ${tables.assets} a
          WHERE NOT EXISTS (
            SELECT 1 FROM ${tables.bindings} b
             WHERE b.operation_id = a.operation_id
               AND b.state IN ('staged', 'submitted', 'queued', 'accepted')
               AND b.updated_at > $1
          )
            AND (
              a.updated_at <= $2
              OR EXISTS (SELECT 1 FROM ${tables.bindings} b WHERE b.operation_id = a.operation_id)
            )
          ORDER BY a.updated_at ASC, a.asset_id ASC
          LIMIT $3`,
        [cfg.orphanCutoffIso, cfg.stagingGraceCutoffIso, cfg.maxDeletesPerRun],
      );

      const victims = selectAssetVictims(
        candidatesRes.rows.map((row) => ({
          session_id: row.session_id,
          asset_id: row.asset_id,
          relative_location: row.relative_location,
          byte_length: Number(row.byte_length ?? 0),
          updated_at: row.updated_at,
        })),
        totalAssetRows,
        totalAssetBytes,
        cfg,
      );

      const candidateLocations = new Set<string>();
      for (const victim of victims) {
        const del = await tx.query(
          `DELETE FROM ${tables.assets} WHERE session_id = $1 AND asset_id = $2`,
          [victim.session_id, victim.asset_id],
        );
        if ((del.rowCount ?? 0) > 0) {
          prunedAssets += 1;
          await tx.query(`DELETE FROM ${tables.aliases} WHERE session_id = $1 AND asset_id = $2`, [
            victim.session_id,
            victim.asset_id,
          ]);
          candidateLocations.add(victim.relative_location);
        }
      }
      for (const loc of candidateLocations) {
        const ref = await tx.query<{ ok: number }>(
          `SELECT 1 AS ok FROM ${tables.assets} WHERE relative_location = $1 LIMIT 1`,
          [loc],
        );
        if (!ref.rows.length) removedLocations.push(loc);
      }
    }

    const totalBindingsRes = await tx.query<{ cnt: number | string }>(
      `SELECT COUNT(*)::bigint AS cnt FROM ${tables.bindings}`,
    );
    const totalBindings = Number(totalBindingsRes.rows[0]?.cnt ?? 0);
    if (totalBindings > 0) {
      const candidatesRes = await tx.query<{
        operation_id: string;
        ordinal: number | string;
        state: string;
        updated_at: string;
      }>(
        `SELECT operation_id, ordinal, state, updated_at
           FROM ${tables.bindings}
          WHERE state IN ('bound', 'nativeReady', 'failed', 'cancelled')
             OR updated_at <= $1
          ORDER BY updated_at ASC, operation_id ASC, ordinal ASC
          LIMIT $2`,
        [cfg.orphanCutoffIso, cfg.maxDeletesPerRun],
      );
      let remainingBindings = totalBindings;
      for (const row of candidatesRes.rows) {
        if (prunedBindings >= cfg.maxDeletesPerRun) break;
        const isSettled =
          row.state === 'bound' ||
          row.state === 'nativeReady' ||
          row.state === 'failed' ||
          row.state === 'cancelled';
        const expired = isSettled
          ? row.updated_at <= cfg.bindingCutoffIso
          : row.updated_at <= cfg.orphanCutoffIso;
        const overCap = isSettled && remainingBindings > cfg.maxBindingRows;
        if (!expired && !overCap) break;
        const del = await tx.query(
          `DELETE FROM ${tables.bindings} WHERE operation_id = $1 AND ordinal = $2`,
          [row.operation_id, Number(row.ordinal)],
        );
        if ((del.rowCount ?? 0) > 0) {
          prunedBindings += 1;
          remainingBindings -= 1;
        }
      }
    }
  });

  for (const loc of removedLocations) {
    deleteControlledAssetFile(stateDir, loc);
  }
  return {
    prunedAliases,
    prunedBindings,
    prunedAssets,
    deletedAssetFiles: removedLocations.length,
  };
}

export interface InputBindingMaintenanceHandle {
  stop(): void;
}

/**
 * Self-rescheduling `setTimeout` maintenance loop (without fixed-interval timers)
 * that periodically runs `pruneRetention()` (expired alias cleanup + bounded
 * `input_bindings`/`controlled_assets` pruning). All timers are `.unref()`ed and
 * cancelled deterministically by `stop()`.
 */
export function startInputBindingMaintenanceScheduler(
  store: Pick<DaemonInputBindingStore, 'pruneRetention'>,
  options: { initialDelayMs?: number; intervalMs?: number } = {},
): InputBindingMaintenanceHandle {
  const initialDelayMs = Math.max(
    10,
    options.initialDelayMs ?? INPUT_BINDING_INITIAL_MAINTENANCE_DELAY_MS,
  );
  const intervalMs = Math.max(10, options.intervalMs ?? INPUT_BINDING_SCHEDULER_INTERVAL_MS);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      void Promise.resolve()
        .then(() => store.pruneRetention())
        .catch((error: unknown) => {
          if (stopped) return;
          console.warn(
            'pier.input_binding.maintenance_failed',
            error instanceof Error ? error.name : 'unknown',
          );
        })
        .finally(() => {
          schedule(intervalMs);
        });
    }, delayMs);
    timer.unref?.();
  };

  schedule(initialDelayMs);
  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
