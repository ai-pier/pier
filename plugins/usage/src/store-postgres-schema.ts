import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { UsageFilterParams } from './model.ts';
import { floorDay, floorHour, type NumericLike } from './store-helpers.ts';

const PG_SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/i;
const USAGE_MIGRATION_LOCK_KEY = 70648215;
const USAGE_MIGRATION_LOCK_SUBKEY = 3;

function quoteIdent(ident: string): string {
  if (!PG_SCHEMA_RE.test(ident)) {
    throw new Error(`Invalid PostgreSQL schema identifier: ${JSON.stringify(ident)}`);
  }
  return `"${ident}"`;
}

export interface UsagePostgresTables {
  readonly schema: string;
  readonly migrations: string;
  readonly watermarks: string;
  readonly calls: string;
  readonly rollups: string;
  readonly meta: string;
  readonly deviceSyncState: string;
}

export function usagePostgresTables(schema: string): UsagePostgresTables {
  const s = quoteIdent(schema);
  return {
    schema: s,
    migrations: `${s}."pier_plugin_migrations"`,
    watermarks: `${s}."pier_usage_scan_watermarks"`,
    calls: `${s}."pier_usage_calls"`,
    rollups: `${s}."pier_usage_rollups"`,
    meta: `${s}."pier_usage_meta"`,
    deviceSyncState: `${s}."pier_usage_device_sync_state"`,
  };
}

export async function migrateUsagePostgresSchema(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(`CREATE SCHEMA IF NOT EXISTS ${tables.schema}`);
    await tx.query('SELECT pg_advisory_xact_lock($1, $2)', [
      USAGE_MIGRATION_LOCK_KEY,
      USAGE_MIGRATION_LOCK_SUBKEY,
    ]);
    await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.migrations} (
        plugin_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (plugin_id, version)
      )
    `);
    const existing = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = $1`,
      ['usage'],
    );
    const appliedVersions = new Set(existing.rows.map((r) => Number(r.version)));
    if (!appliedVersions.has(1)) {
      await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.watermarks} (
        file_path TEXT PRIMARY KEY,
        runtime TEXT NOT NULL,
        root_dir TEXT NOT NULL,
        inode TEXT NOT NULL,
        byte_offset BIGINT NOT NULL DEFAULT 0,
        file_size BIGINT NOT NULL DEFAULT 0,
        mtime_ms BIGINT NOT NULL DEFAULT 0,
        parser_state_json TEXT,
        updated_at TEXT NOT NULL
      )
    `);

      await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.calls} (
        call_key TEXT PRIMARY KEY,
        ts_ms BIGINT NOT NULL,
        runtime TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_kind TEXT NOT NULL,
        wire_api TEXT,
        endpoint_host TEXT,
        raw_model TEXT NOT NULL,
        canonical_model TEXT NOT NULL,
        device_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        parent_session_id TEXT,
        project_key TEXT NOT NULL,
        input_tokens BIGINT NOT NULL,
        output_tokens BIGINT NOT NULL,
        cache_read_tokens BIGINT NOT NULL,
        cache_write_tokens BIGINT NOT NULL,
        cache_write_1h_tokens BIGINT,
        reasoning_tokens BIGINT,
        total_tokens BIGINT NOT NULL,
        accuracy TEXT NOT NULL CHECK (accuracy IN ('exact', 'estimated')),
        source_file TEXT,
        source_kind TEXT NOT NULL,
        sync_seq BIGINT NOT NULL DEFAULT 0
      )
    `);

      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_ts ON ${tables.calls}(ts_ms)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_ts_session ON ${tables.calls}(ts_ms, session_id)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_session ON ${tables.calls}(session_id, ts_ms)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_parent ON ${tables.calls}(parent_session_id, ts_ms)
       WHERE parent_session_id IS NOT NULL`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_dims
       ON ${tables.calls}(ts_ms, channel_id, runtime, canonical_model, device_id)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_device ON ${tables.calls}(device_id, ts_ms)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_file ON ${tables.calls}(source_file)
       WHERE source_file IS NOT NULL`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_sync_seq ON ${tables.calls}(sync_seq)`,
      );

      await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.rollups} (
        granularity TEXT NOT NULL CHECK (granularity IN ('hour', 'day')),
        bucket_ms BIGINT NOT NULL,
        runtime TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_kind TEXT NOT NULL,
        canonical_model TEXT NOT NULL,
        device_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        is_subagent SMALLINT NOT NULL DEFAULT 0,
        accuracy TEXT NOT NULL CHECK (accuracy IN ('exact', 'estimated')),
        call_count BIGINT NOT NULL DEFAULT 0,
        input_tokens BIGINT NOT NULL DEFAULT 0,
        output_tokens BIGINT NOT NULL DEFAULT 0,
        cache_read_tokens BIGINT NOT NULL DEFAULT 0,
        cache_write_tokens BIGINT NOT NULL DEFAULT 0,
        cache_write_1h_tokens BIGINT NOT NULL DEFAULT 0,
        reasoning_tokens BIGINT NOT NULL DEFAULT 0,
        reasoning_known_calls BIGINT NOT NULL DEFAULT 0,
        cache_write_1h_known_calls BIGINT NOT NULL DEFAULT 0,
        total_tokens BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (
          granularity, bucket_ms, runtime, channel_id,
          canonical_model, device_id, project_key, is_subagent, accuracy
        )
      )
    `);
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_rollups_lookup
       ON ${tables.rollups}(granularity, bucket_ms)`,
      );

      await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.meta} (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

      await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.deviceSyncState} (
        device_id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'node',
        is_local SMALLINT NOT NULL DEFAULT 0,
        owner_id TEXT,
        platform TEXT,
        last_cursor BIGINT NOT NULL DEFAULT 0,
        node_epoch TEXT,
        last_sync_at TEXT,
        last_success_at TEXT,
        last_seen_at TEXT,
        last_sync_duration_ms DOUBLE PRECISION,
        calls_synced_total BIGINT NOT NULL DEFAULT 0,
        files_tracked BIGINT NOT NULL DEFAULT 0,
        runtimes_json TEXT NOT NULL DEFAULT '[]',
        last_error TEXT,
        last_error_code TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
      )
    `);

      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name) VALUES ($1, $2, $3)`,
        ['usage', 1, '001_usage_initial'],
      );
    }

    if (!appliedVersions.has(2)) {
      await tx.query(
        `ALTER TABLE ${tables.calls} ADD COLUMN IF NOT EXISTS sync_generation BIGINT NOT NULL DEFAULT 0`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_usage_calls_device_gen
         ON ${tables.calls}(device_id, sync_generation)`,
      );
      await tx.query(
        `ALTER TABLE ${tables.deviceSyncState} ADD COLUMN IF NOT EXISTS pending_epoch TEXT`,
      );
      await tx.query(
        `ALTER TABLE ${tables.deviceSyncState} ADD COLUMN IF NOT EXISTS pending_cursor BIGINT NOT NULL DEFAULT 0`,
      );
      await tx.query(
        `ALTER TABLE ${tables.deviceSyncState} ADD COLUMN IF NOT EXISTS reconcile_generation BIGINT NOT NULL DEFAULT 0`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name) VALUES ($1, $2, $3)`,
        ['usage', 2, '002_usage_reconcile_generation'],
      );
    }
  });
}

export type ExistingCallPgRow = {
  call_key: string;
  ts_ms: NumericLike;
  runtime: string;
  channel_id: string;
  channel_kind: string;
  wire_api: string | null;
  endpoint_host: string | null;
  raw_model: string;
  canonical_model: string;
  device_id: string;
  session_id: string;
  parent_session_id: string | null;
  project_key: string;
  input_tokens: NumericLike;
  output_tokens: NumericLike;
  cache_read_tokens: NumericLike;
  cache_write_tokens: NumericLike;
  cache_write_1h_tokens: NumericLike;
  reasoning_tokens: NumericLike;
  total_tokens: NumericLike;
  accuracy: string;
  source_file: string | null;
  source_kind: string;
  sync_generation?: NumericLike;
};

export function buildPgCallsWhere(
  filter: UsageFilterParams,
  sinceMs: number,
  untilMs: number,
  visibleSessionIds?: readonly string[],
): { sql: string; params: unknown[]; empty: boolean } {
  if (visibleSessionIds !== undefined && visibleSessionIds.length === 0) {
    return { sql: '1 = 0', params: [], empty: true };
  }
  const params: unknown[] = [];
  const push = (val: unknown): number => {
    params.push(val);
    return params.length;
  };
  const clauses: string[] = [`ts_ms >= $${push(sinceMs)}`, `ts_ms <= $${push(untilMs)}`];

  if (visibleSessionIds !== undefined) {
    const idx = push([...visibleSessionIds]);
    clauses.push(`(session_id = ANY($${idx}::text[]) OR parent_session_id = ANY($${idx}::text[]))`);
  }
  if (filter.channel) {
    clauses.push(`channel_id = $${push(filter.channel)}`);
  }
  if (filter.runtime) {
    clauses.push(`runtime = $${push(filter.runtime)}`);
  }
  if (filter.model) {
    const idx = push(filter.model);
    clauses.push(`(canonical_model = $${idx} OR raw_model = $${idx})`);
  }
  if (filter.device) {
    clauses.push(`device_id = $${push(filter.device)}`);
  }
  if (filter.project) {
    clauses.push(`project_key = $${push(filter.project)}`);
  }
  if (filter.sessionId) {
    const idx = push(filter.sessionId);
    if (filter.includeSubagents === false) {
      clauses.push(`session_id = $${idx}`);
    } else {
      clauses.push(`(session_id = $${idx} OR parent_session_id = $${idx})`);
    }
  } else if (filter.includeSubagents === false) {
    clauses.push('parent_session_id IS NULL');
  }
  if (filter.accuracy && filter.accuracy !== 'all') {
    clauses.push(`accuracy = $${push(filter.accuracy)}`);
  }
  return { sql: clauses.join(' AND '), params, empty: false };
}

export function buildPgRollupsWhere(
  granularity: 'hour' | 'day',
  filter: UsageFilterParams,
  sinceMs: number,
  untilMs: number,
): { sql: string; params: unknown[] } {
  const startBucket = granularity === 'hour' ? floorHour(sinceMs) : floorDay(sinceMs);
  const endBucket = granularity === 'hour' ? floorHour(untilMs) : floorDay(untilMs);
  const params: unknown[] = [];
  const push = (val: unknown): number => {
    params.push(val);
    return params.length;
  };
  const clauses: string[] = [
    `granularity = $${push(granularity)}`,
    `bucket_ms >= $${push(startBucket)}`,
    `bucket_ms <= $${push(endBucket)}`,
  ];

  if (filter.channel) {
    clauses.push(`channel_id = $${push(filter.channel)}`);
  }
  if (filter.runtime) {
    clauses.push(`runtime = $${push(filter.runtime)}`);
  }
  if (filter.model) {
    clauses.push(`canonical_model = $${push(filter.model)}`);
  }
  if (filter.device) {
    clauses.push(`device_id = $${push(filter.device)}`);
  }
  if (filter.project) {
    clauses.push(`project_key = $${push(filter.project)}`);
  }
  if (filter.includeSubagents === false) {
    clauses.push('is_subagent = 0');
  }
  if (filter.accuracy && filter.accuracy !== 'all') {
    clauses.push(`accuracy = $${push(filter.accuracy)}`);
  }
  return { sql: clauses.join(' AND '), params };
}
