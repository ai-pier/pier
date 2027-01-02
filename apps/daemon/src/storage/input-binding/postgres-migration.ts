import {
  advisoryLockKey,
  qualifiedTable,
  validatePostgresSchema,
  type PostgresMigration,
} from '../postgres-schema-helpers.ts';
import type { PgRunner } from '../postgres.ts';

export const INPUT_BINDINGS_MIGRATION_VERSION = 24;
export const INPUT_BINDINGS_MIGRATION_NAME = '024_input_bindings_and_controlled_assets';

export interface PostgresInputBindingTableNames {
  readonly schema: string;
  readonly bindings: string;
  readonly assets: string;
  readonly aliases: string;
}

export function postgresInputBindingTables(rawSchema?: string): PostgresInputBindingTableNames {
  const schema = validatePostgresSchema(rawSchema);
  return {
    schema,
    bindings: qualifiedTable(schema, 'pier_input_bindings'),
    assets: qualifiedTable(schema, 'pier_controlled_assets'),
    aliases: qualifiedTable(schema, 'pier_controlled_asset_aliases'),
  };
}

export function inputBindingSchemaStatements(rawSchema?: string): readonly string[] {
  const t = postgresInputBindingTables(rawSchema);
  return [
    `CREATE TABLE IF NOT EXISTS ${t.bindings} (
      workspace_id TEXT NOT NULL DEFAULT 'local',
      source TEXT NOT NULL,
      session_id TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL DEFAULT 0,
      client_message_id TEXT,
      native_group_id TEXT,
      native_turn_id TEXT,
      native_input_ids_json TEXT,
      assets_json TEXT,
      baseline_json TEXT,
      proof_kind TEXT NOT NULL,
      state TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (operation_id, ordinal)
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS pier_input_bindings_unique_native_group_idx
      ON ${t.bindings}(workspace_id, source, native_session_id, native_group_id)
      WHERE native_group_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS pier_input_bindings_session_idx
      ON ${t.bindings}(session_id, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS pier_input_bindings_updated_idx
      ON ${t.bindings}(updated_at ASC)`,
    `CREATE TABLE IF NOT EXISTS ${t.assets} (
      asset_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL DEFAULT 0,
      media_type TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      relative_location TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('staged', 'readable', 'failed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, asset_id)
    )`,
    `CREATE INDEX IF NOT EXISTS pier_controlled_assets_operation_idx
      ON ${t.assets}(operation_id)`,
    `CREATE INDEX IF NOT EXISTS pier_controlled_assets_updated_idx
      ON ${t.assets}(updated_at ASC)`,
    `CREATE TABLE IF NOT EXISTS ${t.aliases} (
      session_id TEXT NOT NULL,
      legacy_key TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, legacy_key)
    )`,
    `CREATE INDEX IF NOT EXISTS pier_controlled_asset_aliases_expires_idx
      ON ${t.aliases}(expires_at)`,
  ];
}

/**
 * Advisory-locked PostgreSQL migration provisioning `pier_input_bindings`,
 * `pier_controlled_assets`, and `pier_controlled_asset_aliases`, plus cold-upgrade
 * `permission-default` revision baseline alignment.
 */
export function buildInputBindingsMigration(): PostgresMigration {
  return {
    version: INPUT_BINDINGS_MIGRATION_VERSION,
    name: INPUT_BINDINGS_MIGRATION_NAME,
    statements(rawSchema: string): readonly string[] {
      const schema = validatePostgresSchema(rawSchema);
      const journalSettings = qualifiedTable(schema, 'pier_journal_settings');
      return [
        ...inputBindingSchemaStatements(schema),
        `INSERT INTO ${journalSettings} (key, value)
         SELECT 'workspace:default-dispatch-permission-mode:revision', '1'
          WHERE EXISTS (
            SELECT 1 FROM ${journalSettings}
             WHERE key = 'workspace:default-dispatch-permission-mode'
               AND value <> 'unset'
          )
         ON CONFLICT (key) DO NOTHING`,
      ];
    },
  };
}

/**
 * Fast-path check for normal boots where `POSTGRES_MIGRATIONS` v24 already ran
 * (0 DDL), with a schema-scoped `pg_advisory_xact_lock` fallback for standalone
 * store callers so concurrent boots never race on `CREATE TABLE IF NOT EXISTS`.
 */
export async function ensurePostgresInputBindingTables(
  runner: PgRunner,
  rawSchema?: string,
): Promise<void> {
  const t = postgresInputBindingTables(rawSchema);
  const check = await runner.query<{
    bindings: string | null;
    assets: string | null;
    aliases: string | null;
  }>(`SELECT to_regclass($1) AS bindings, to_regclass($2) AS assets, to_regclass($3) AS aliases`, [
    t.bindings,
    t.assets,
    t.aliases,
  ]);
  const row = check.rows[0];
  if (row?.bindings && row?.assets && row?.aliases) return;

  const lockKey = advisoryLockKey('ai-pier:input-binding-schema', t.schema);
  await runner.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
    for (const statement of inputBindingSchemaStatements(t.schema)) {
      await tx.query(statement);
    }
  });
}
