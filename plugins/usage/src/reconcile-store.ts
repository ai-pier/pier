import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { nonNegativeInt } from './model.ts';
import {
  floorDay,
  floorHour,
  parseIntNum,
  parseNullableInt,
  type NumericLike,
} from './store-helpers.ts';
import type { UsagePostgresTables } from './store-postgres-schema.ts';
import type { StoredDeviceSyncState, UsageEpochReconcileCommitResult } from './store-types.ts';

type SqliteCallRollupRow = {
  call_key: string;
  ts_ms: number;
  runtime: string;
  channel_id: string;
  channel_kind: string;
  canonical_model: string;
  device_id: string;
  project_key: string;
  parent_session_id: string | null;
  accuracy: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number;
};

type PgCallRollupRow = {
  call_key: string;
  ts_ms: NumericLike;
  runtime: string;
  channel_id: string;
  channel_kind: string;
  canonical_model: string;
  device_id: string;
  project_key: string;
  parent_session_id: string | null;
  accuracy: string;
  input_tokens: NumericLike;
  output_tokens: NumericLike;
  cache_read_tokens: NumericLike;
  cache_write_tokens: NumericLike;
  cache_write_1h_tokens: NumericLike;
  reasoning_tokens: NumericLike;
  total_tokens: NumericLike;
};

/** Ensure SQLite has the reconcile-generation columns and indexes required for multi-round epoch sync. */
export function ensureSqliteReconcileSchema(db: DatabaseSync): void {
  const callCols = db.prepare('PRAGMA table_info(usage_calls)').all() as Array<{ name: string }>;
  if (!callCols.some((c) => c.name === 'sync_generation')) {
    db.exec('ALTER TABLE usage_calls ADD COLUMN sync_generation INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_usage_calls_device_gen ON usage_calls(device_id, sync_generation)',
  );

  const syncCols = db.prepare('PRAGMA table_info(device_sync_state)').all() as Array<{
    name: string;
  }>;
  const syncColNames = new Set(syncCols.map((c) => c.name));
  if (!syncColNames.has('pending_epoch')) {
    db.exec('ALTER TABLE device_sync_state ADD COLUMN pending_epoch TEXT');
  }
  if (!syncColNames.has('pending_cursor')) {
    db.exec('ALTER TABLE device_sync_state ADD COLUMN pending_cursor INTEGER NOT NULL DEFAULT 0');
  }
  if (!syncColNames.has('reconcile_generation')) {
    db.exec(
      'ALTER TABLE device_sync_state ADD COLUMN reconcile_generation INTEGER NOT NULL DEFAULT 0',
    );
  }
}

export function allocateSqliteReconcileGeneration(db: DatabaseSync): number {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare("SELECT value FROM usage_meta WHERE key = 'next_reconcile_gen'")
      .get() as { value: string } | undefined;
    const prev = row ? parseIntNum(row.value) : 0;
    const next = Math.max(0, prev) + 1;
    db.prepare(
      "INSERT OR REPLACE INTO usage_meta (key, value) VALUES ('next_reconcile_gen', ?)",
    ).run(String(next));
    db.exec('COMMIT');
    return next;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function allocatePgReconcileGeneration(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO ${tables.meta} (key, value) VALUES ('next_reconcile_gen', '0')
       ON CONFLICT (key) DO NOTHING`,
    );
    const row = await tx.query<{ value: string }>(
      `SELECT value FROM ${tables.meta} WHERE key = 'next_reconcile_gen' FOR UPDATE`,
    );
    const next = Math.max(0, parseIntNum(row.rows[0]?.value)) + 1;
    await tx.query(`UPDATE ${tables.meta} SET value = $1 WHERE key = 'next_reconcile_gen'`, [
      String(next),
    ]);
    return next;
  });
}

function runSqliteDeviceSyncUpsert(db: DatabaseSync, state: StoredDeviceSyncState): void {
  db.prepare(
    `INSERT INTO device_sync_state (
      device_id, device_name, role, is_local, owner_id, platform,
      last_cursor, node_epoch, pending_epoch, pending_cursor, reconcile_generation,
      last_sync_at, last_success_at, last_seen_at,
      last_sync_duration_ms, calls_synced_total, files_tracked, runtimes_json,
      last_error, last_error_code, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET
      device_name = excluded.device_name,
      role = excluded.role,
      is_local = excluded.is_local,
      owner_id = excluded.owner_id,
      platform = excluded.platform,
      last_cursor = excluded.last_cursor,
      node_epoch = excluded.node_epoch,
      pending_epoch = excluded.pending_epoch,
      pending_cursor = excluded.pending_cursor,
      reconcile_generation = MAX(device_sync_state.reconcile_generation, excluded.reconcile_generation),
      last_sync_at = excluded.last_sync_at,
      last_success_at = COALESCE(excluded.last_success_at, device_sync_state.last_success_at),
      last_seen_at = COALESCE(excluded.last_seen_at, device_sync_state.last_seen_at),
      last_sync_duration_ms = excluded.last_sync_duration_ms,
      calls_synced_total = excluded.calls_synced_total,
      files_tracked = excluded.files_tracked,
      runtimes_json = excluded.runtimes_json,
      last_error = excluded.last_error,
      last_error_code = excluded.last_error_code,
      status = excluded.status`,
  ).run(
    state.deviceId,
    state.deviceName,
    state.role,
    state.isLocal ? 1 : 0,
    state.ownerId,
    state.platform,
    nonNegativeInt(state.lastCursor),
    state.nodeEpoch,
    state.pendingEpoch ?? null,
    nonNegativeInt(state.pendingCursor ?? 0),
    nonNegativeInt(state.reconcileGeneration ?? 0),
    state.lastSyncAt,
    state.lastSuccessAt,
    state.lastSeenAt,
    state.lastSyncDurationMs,
    nonNegativeInt(state.callsSyncedTotal),
    nonNegativeInt(state.filesTracked),
    JSON.stringify([...new Set(state.runtimesScanned)].sort()),
    state.lastError,
    state.lastErrorCode,
    state.status,
  );
}

export function upsertSqliteDeviceSyncState(db: DatabaseSync, state: StoredDeviceSyncState): void {
  if (state.guardIdleGeneration === undefined) {
    runSqliteDeviceSyncUpsert(db, state);
    return;
  }
  const expectedGen = state.guardIdleGeneration;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare(
        'SELECT reconcile_generation, pending_epoch FROM device_sync_state WHERE device_id = ?',
      )
      .get(state.deviceId) as
      | { reconcile_generation?: number; pending_epoch?: string | null }
      | undefined;
    if (
      row &&
      (parseIntNum(row.reconcile_generation) !== expectedGen || Boolean(row.pending_epoch))
    ) {
      db.exec('ROLLBACK');
      return;
    }
    runSqliteDeviceSyncUpsert(db, state);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function runPgDeviceSyncUpsert(
  executor: PluginSqlExecutor,
  tables: UsagePostgresTables,
  state: StoredDeviceSyncState,
): Promise<void> {
  await executor.query(
    `INSERT INTO ${tables.deviceSyncState} (
      device_id, device_name, role, is_local, owner_id, platform,
      last_cursor, node_epoch, pending_epoch, pending_cursor, reconcile_generation,
      last_sync_at, last_success_at, last_seen_at,
      last_sync_duration_ms, calls_synced_total, files_tracked, runtimes_json,
      last_error, last_error_code, status
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
    ON CONFLICT (device_id) DO UPDATE SET
      device_name = EXCLUDED.device_name,
      role = EXCLUDED.role,
      is_local = EXCLUDED.is_local,
      owner_id = EXCLUDED.owner_id,
      platform = EXCLUDED.platform,
      last_cursor = EXCLUDED.last_cursor,
      node_epoch = EXCLUDED.node_epoch,
      pending_epoch = EXCLUDED.pending_epoch,
      pending_cursor = EXCLUDED.pending_cursor,
      reconcile_generation = GREATEST(${tables.deviceSyncState}.reconcile_generation, EXCLUDED.reconcile_generation),
      last_sync_at = EXCLUDED.last_sync_at,
      last_success_at = COALESCE(EXCLUDED.last_success_at, ${tables.deviceSyncState}.last_success_at),
      last_seen_at = COALESCE(EXCLUDED.last_seen_at, ${tables.deviceSyncState}.last_seen_at),
      last_sync_duration_ms = EXCLUDED.last_sync_duration_ms,
      calls_synced_total = EXCLUDED.calls_synced_total,
      files_tracked = EXCLUDED.files_tracked,
      runtimes_json = EXCLUDED.runtimes_json,
      last_error = EXCLUDED.last_error,
      last_error_code = EXCLUDED.last_error_code,
      status = EXCLUDED.status`,
    [
      state.deviceId,
      state.deviceName,
      state.role,
      state.isLocal ? 1 : 0,
      state.ownerId,
      state.platform,
      nonNegativeInt(state.lastCursor),
      state.nodeEpoch,
      state.pendingEpoch ?? null,
      nonNegativeInt(state.pendingCursor ?? 0),
      nonNegativeInt(state.reconcileGeneration ?? 0),
      state.lastSyncAt,
      state.lastSuccessAt,
      state.lastSeenAt,
      state.lastSyncDurationMs,
      nonNegativeInt(state.callsSyncedTotal),
      nonNegativeInt(state.filesTracked),
      JSON.stringify([...new Set(state.runtimesScanned)].sort()),
      state.lastError,
      state.lastErrorCode,
      state.status,
    ],
  );
}

export async function upsertPgDeviceSyncState(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
  state: StoredDeviceSyncState,
): Promise<void> {
  if (state.guardIdleGeneration === undefined) {
    await runPgDeviceSyncUpsert(db, tables, state);
    return;
  }
  const expectedGen = state.guardIdleGeneration;
  await db.transaction(async (tx) => {
    const res = await tx.query<{
      reconcile_generation: NumericLike;
      pending_epoch: string | null;
    }>(
      `SELECT reconcile_generation, pending_epoch FROM ${tables.deviceSyncState} WHERE device_id = $1 FOR UPDATE`,
      [state.deviceId],
    );
    const row = res.rows[0];
    if (
      row &&
      (parseIntNum(row.reconcile_generation) !== expectedGen || Boolean(row.pending_epoch))
    ) {
      return;
    }
    await runPgDeviceSyncUpsert(tx, tables, state);
  });
}

/**
 * Atomically claim or update an active reconcile generation in SQLite (`BEGIN IMMEDIATE`).
 * `reconcile_generation` is a monotonic per-device high-water mark that is NEVER reset to 0:
 * - Rejects any generation strictly below the persisted high-water mark.
 * - Rejects re-claiming a generation that has already committed (`pending_epoch IS NULL`).
 */
export function beginSqliteDeviceEpochReconcile(
  db: DatabaseSync,
  deviceId: string,
  reconcileGeneration: number,
  state: StoredDeviceSyncState,
): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare(
        'SELECT reconcile_generation, pending_epoch FROM device_sync_state WHERE device_id = ?',
      )
      .get(deviceId) as
      | { reconcile_generation?: number; pending_epoch?: string | null }
      | undefined;
    const persistedGen = parseIntNum(row?.reconcile_generation);
    const hasPending = Boolean(row?.pending_epoch);
    if (reconcileGeneration < persistedGen) {
      db.exec('ROLLBACK');
      return false;
    }
    if (reconcileGeneration === persistedGen && persistedGen > 0 && !hasPending) {
      db.exec('ROLLBACK');
      return false;
    }
    runSqliteDeviceSyncUpsert(db, {
      ...state,
      pendingEpoch: state.pendingEpoch ?? '__pending__',
      reconcileGeneration,
    });
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Atomically claim or update an active reconcile generation in PostgreSQL (`FOR UPDATE`).
 */
export async function beginPgDeviceEpochReconcile(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
  deviceId: string,
  reconcileGeneration: number,
  state: StoredDeviceSyncState,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const res = await tx.query<{
      reconcile_generation: NumericLike;
      pending_epoch: string | null;
    }>(
      `SELECT reconcile_generation, pending_epoch FROM ${tables.deviceSyncState} WHERE device_id = $1 FOR UPDATE`,
      [deviceId],
    );
    const persistedGen = parseIntNum(res.rows[0]?.reconcile_generation);
    const hasPending = Boolean(res.rows[0]?.pending_epoch);
    if (reconcileGeneration < persistedGen) {
      return false;
    }
    if (reconcileGeneration === persistedGen && persistedGen > 0 && !hasPending) {
      return false;
    }
    await runPgDeviceSyncUpsert(tx, tables, {
      ...state,
      pendingEpoch: state.pendingEpoch ?? '__pending__',
      reconcileGeneration,
    });
    return true;
  });
}

/**
 * Atomically prune all calls for `deviceId` whose `sync_generation` does not match
 * `reconcileGeneration`, reverse their rollup contributions, and publish `nextState`
 * (switching `node_epoch` and clearing `pending_epoch`/`pending_cursor`, while preserving
 * `reconcile_generation` as a monotonic high-water mark so late older generations from
 * other instances can never reclaim or delete newer calls).
 */
export function commitSqliteDeviceEpochReconcile(
  db: DatabaseSync,
  upsertRollupStmt: StatementSync,
  deviceId: string,
  reconcileGeneration: number,
  nextState: StoredDeviceSyncState,
): UsageEpochReconcileCommitResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const stateRow = db
      .prepare(
        'SELECT reconcile_generation, pending_epoch FROM device_sync_state WHERE device_id = ?',
      )
      .get(deviceId) as
      | { reconcile_generation?: number; pending_epoch?: string | null }
      | undefined;
    const persistedGen = parseIntNum(stateRow?.reconcile_generation);
    if (persistedGen !== reconcileGeneration || !stateRow?.pending_epoch) {
      db.exec('ROLLBACK');
      return { removed: 0, committed: false };
    }

    const staleRows = db
      .prepare(
        `SELECT call_key, ts_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
                project_key, parent_session_id, accuracy, input_tokens, output_tokens,
                cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                reasoning_tokens, total_tokens
         FROM usage_calls WHERE device_id = ? AND sync_generation != ?`,
      )
      .all(deviceId, reconcileGeneration) as SqliteCallRollupRow[];

    const delStmt = db.prepare('DELETE FROM usage_calls WHERE call_key = ?');
    for (const row of staleRows) {
      const isSubagent = row.parent_session_id ? 1 : 0;
      const cw1h = row.cache_write_1h_tokens ?? 0;
      const reasoning = row.reasoning_tokens ?? 0;
      const reasoningKnown = row.reasoning_tokens !== null ? -1 : 0;
      const cw1hKnown = row.cache_write_1h_tokens !== null ? -1 : 0;
      for (const [granularity, bucketMs] of [
        ['hour', floorHour(row.ts_ms)],
        ['day', floorDay(row.ts_ms)],
      ] as const) {
        upsertRollupStmt.run(
          granularity,
          bucketMs,
          row.runtime,
          row.channel_id,
          row.channel_kind,
          row.canonical_model,
          row.device_id,
          row.project_key,
          isSubagent,
          row.accuracy,
          -1,
          -row.input_tokens,
          -row.output_tokens,
          -row.cache_read_tokens,
          -row.cache_write_tokens,
          -cw1h,
          -reasoning,
          reasoningKnown,
          cw1hKnown,
          -row.total_tokens,
        );
      }
      delStmt.run(row.call_key);
    }

    if (staleRows.length > 0) {
      db.exec('DELETE FROM usage_rollups WHERE call_count <= 0 AND total_tokens <= 0');
    }

    runSqliteDeviceSyncUpsert(db, {
      ...nextState,
      pendingEpoch: null,
      pendingCursor: 0,
      reconcileGeneration,
    });

    db.exec('COMMIT');
    return { removed: staleRows.length, committed: true };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function subtractPgRollup(
  tx: PluginSqlExecutor,
  tables: UsagePostgresTables,
  row: PgCallRollupRow,
): Promise<void> {
  const tsMs = parseIntNum(row.ts_ms);
  const cw1h = parseNullableInt(row.cache_write_1h_tokens);
  const reasoning = parseNullableInt(row.reasoning_tokens);
  const isSubagent = row.parent_session_id ? 1 : 0;
  for (const [granularity, bucketMs] of [
    ['hour', floorHour(tsMs)],
    ['day', floorDay(tsMs)],
  ] as const) {
    await tx.query(
      `INSERT INTO ${tables.rollups} (
        granularity, bucket_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
        project_key, is_subagent, accuracy,
        call_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cache_write_1h_tokens, reasoning_tokens, reasoning_known_calls, cache_write_1h_known_calls, total_tokens
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
      ON CONFLICT (
        granularity, bucket_ms, runtime, channel_id, canonical_model, device_id, project_key, is_subagent, accuracy
      ) DO UPDATE SET
        channel_kind = EXCLUDED.channel_kind,
        call_count = GREATEST(0, ${tables.rollups}.call_count + EXCLUDED.call_count),
        input_tokens = GREATEST(0, ${tables.rollups}.input_tokens + EXCLUDED.input_tokens),
        output_tokens = GREATEST(0, ${tables.rollups}.output_tokens + EXCLUDED.output_tokens),
        cache_read_tokens = GREATEST(0, ${tables.rollups}.cache_read_tokens + EXCLUDED.cache_read_tokens),
        cache_write_tokens = GREATEST(0, ${tables.rollups}.cache_write_tokens + EXCLUDED.cache_write_tokens),
        cache_write_1h_tokens = GREATEST(0, ${tables.rollups}.cache_write_1h_tokens + EXCLUDED.cache_write_1h_tokens),
        reasoning_tokens = GREATEST(0, ${tables.rollups}.reasoning_tokens + EXCLUDED.reasoning_tokens),
        reasoning_known_calls = GREATEST(0, ${tables.rollups}.reasoning_known_calls + EXCLUDED.reasoning_known_calls),
        cache_write_1h_known_calls = GREATEST(0, ${tables.rollups}.cache_write_1h_known_calls + EXCLUDED.cache_write_1h_known_calls),
        total_tokens = GREATEST(0, ${tables.rollups}.total_tokens + EXCLUDED.total_tokens)`,
      [
        granularity,
        bucketMs,
        row.runtime,
        row.channel_id,
        row.channel_kind,
        row.canonical_model,
        row.device_id,
        row.project_key,
        isSubagent,
        row.accuracy,
        -1,
        -parseIntNum(row.input_tokens),
        -parseIntNum(row.output_tokens),
        -parseIntNum(row.cache_read_tokens),
        -parseIntNum(row.cache_write_tokens),
        -(cw1h ?? 0),
        -(reasoning ?? 0),
        reasoning !== null ? -1 : 0,
        cw1h !== null ? -1 : 0,
        -parseIntNum(row.total_tokens),
      ],
    );
  }
}

/**
 * PostgreSQL-symmetric atomic epoch reconcile commit:
 * - Verifies `reconcile_generation` under `FOR UPDATE` so a superseded generation can never prune
 *   or publish over a newer generation.
 * - Uses atomic `DELETE ... RETURNING` and reverses rollups strictly from the rows actually deleted.
 */
export async function commitPgDeviceEpochReconcile(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
  deviceId: string,
  reconcileGeneration: number,
  nextState: StoredDeviceSyncState,
): Promise<UsageEpochReconcileCommitResult> {
  return db.transaction(async (tx) => {
    const stateRes = await tx.query<{
      reconcile_generation: NumericLike;
      pending_epoch: string | null;
    }>(
      `SELECT reconcile_generation, pending_epoch FROM ${tables.deviceSyncState} WHERE device_id = $1 FOR UPDATE`,
      [deviceId],
    );
    const persistedGen = parseIntNum(stateRes.rows[0]?.reconcile_generation);
    if (persistedGen !== reconcileGeneration || !stateRes.rows[0]?.pending_epoch) {
      return { removed: 0, committed: false };
    }

    const deleted = await tx.query<PgCallRollupRow>(
      `DELETE FROM ${tables.calls}
       WHERE device_id = $1 AND sync_generation <> $2
       RETURNING call_key, ts_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
                 project_key, parent_session_id, accuracy, input_tokens, output_tokens,
                 cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                 reasoning_tokens, total_tokens`,
      [deviceId, reconcileGeneration],
    );
    for (const row of deleted.rows) {
      await subtractPgRollup(tx, tables, row);
    }
    if (deleted.rows.length > 0) {
      await tx.query(`DELETE FROM ${tables.rollups} WHERE call_count <= 0 AND total_tokens <= 0`);
    }
    await runPgDeviceSyncUpsert(tx, tables, {
      ...nextState,
      pendingEpoch: null,
      pendingCursor: 0,
      reconcileGeneration,
    });
    return { removed: deleted.rows.length, committed: true };
  });
}
