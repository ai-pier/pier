import { createHash } from 'node:crypto';
import type { SqlExecutor } from './types.ts';
import { buildInputBindingsMigration } from './input-binding/postgres-migration.ts';
import { buildWebSessionsMigration } from './postgres-web-sessions.ts';
import { buildSessionGroupsMigration } from './postgres-session-groups.ts';
import {
  buildSessionGroupSyncIntentsMigration,
  buildSessionGroupSyncIntentsV27Migration,
} from './session-groups-sync.ts';

export const VALID_POSTGRES_SCHEMA_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/i;

export interface PostgresMigration {
  readonly version: number;
  readonly name: string;
  statements(schema: string): readonly string[];
}

export interface PostgresTableNames {
  readonly schema: string;
  readonly migrations: string;
  readonly deviceSettings: string;
  readonly deviceInvitations: string;
  readonly devices: string;
  readonly hubUplinks: string;
  readonly remoteOperations: string;
  readonly journalSettings: string;
  readonly accessLinks: string;
  readonly browserGrants: string;
  readonly passwordAuth: string;
  readonly passwordSessions: string;
  readonly passwordAttempts: string;
  readonly webSessions: string;
  readonly sessionShares: string;
  readonly shareSessions: string;
  readonly sessionGrants: string;
  readonly sends: string;
  readonly sessionMcp: string;
  readonly sessionProviders: string;
  readonly sessionPermissions: string;
  readonly sessionPermissionLocks: string;
  readonly sessionIsolation: string;
  readonly sessionTitles: string;
  readonly sessionMessageQueue: string;
  readonly sessionReadCursors: string;
  readonly pluginStateKv: string;
  readonly sessionSearchSessions: string;
  readonly sessionSearchMessages: string;
  readonly sessionGroups: string;
  readonly sessionGroupMembers: string;
  readonly sessionGroupHandoffs: string;
  readonly sessionGroupSyncIntents: string;
}

/**
 * Validate a PostgreSQL schema identifier strictly to prevent SQL injection.
 * Defaults to `'public'` when omitted or empty.
 */
export function validatePostgresSchema(schema?: string): string {
  if (schema === undefined) return 'public';
  const trimmed = schema.trim();
  if (!trimmed) {
    throw new Error('Invalid PostgreSQL schema: schema name must not be empty');
  }
  if (!VALID_POSTGRES_SCHEMA_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid PostgreSQL schema "${trimmed}": must match /^[a-z_][a-z0-9_]{0,62}$/i`,
    );
  }
  return trimmed;
}

export function quoteIdent(identifier: string): string {
  if (!VALID_POSTGRES_SCHEMA_PATTERN.test(identifier)) {
    throw new Error(`Invalid PostgreSQL identifier "${identifier}"`);
  }
  return `"${identifier}"`;
}

export function qualifiedTable(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

export function postgresTables(rawSchema?: string): PostgresTableNames {
  const schema = validatePostgresSchema(rawSchema);
  return {
    schema,
    migrations: qualifiedTable(schema, 'pier_schema_migrations'),
    deviceSettings: qualifiedTable(schema, 'pier_device_settings'),
    deviceInvitations: qualifiedTable(schema, 'pier_device_invitations'),
    devices: qualifiedTable(schema, 'pier_devices'),
    hubUplinks: qualifiedTable(schema, 'pier_hub_uplinks'),
    remoteOperations: qualifiedTable(schema, 'pier_remote_operations'),
    journalSettings: qualifiedTable(schema, 'pier_journal_settings'),
    accessLinks: qualifiedTable(schema, 'pier_access_links'),
    browserGrants: qualifiedTable(schema, 'pier_browser_grants'),
    passwordAuth: qualifiedTable(schema, 'pier_password_auth'),
    passwordSessions: qualifiedTable(schema, 'pier_password_sessions'),
    passwordAttempts: qualifiedTable(schema, 'pier_password_attempts'),
    webSessions: qualifiedTable(schema, 'pier_web_sessions'),
    sessionShares: qualifiedTable(schema, 'pier_session_shares'),
    shareSessions: qualifiedTable(schema, 'pier_share_sessions'),
    sessionGrants: qualifiedTable(schema, 'pier_session_grants'),
    sends: qualifiedTable(schema, 'pier_sends'),
    sessionMcp: qualifiedTable(schema, 'pier_session_mcp'),
    sessionProviders: qualifiedTable(schema, 'pier_session_providers'),
    sessionPermissions: qualifiedTable(schema, 'pier_session_permissions'),
    sessionPermissionLocks: qualifiedTable(schema, 'pier_session_permission_locks'),
    sessionIsolation: qualifiedTable(schema, 'pier_session_isolation'),
    sessionTitles: qualifiedTable(schema, 'pier_session_titles'),
    sessionMessageQueue: qualifiedTable(schema, 'pier_session_message_queue'),
    sessionReadCursors: qualifiedTable(schema, 'pier_session_read_cursors'),
    pluginStateKv: qualifiedTable(schema, 'pier_plugin_state_kv'),
    sessionSearchSessions: qualifiedTable(schema, 'pier_session_search_sessions'),
    sessionSearchMessages: qualifiedTable(schema, 'pier_session_search_messages'),
    sessionGroups: qualifiedTable(schema, 'pier_session_groups'),
    sessionGroupMembers: qualifiedTable(schema, 'pier_session_group_members'),
    sessionGroupHandoffs: qualifiedTable(schema, 'pier_session_group_handoffs'),
    sessionGroupSyncIntents: qualifiedTable(schema, 'pier_session_group_sync_intents'),
  };
}

/** Deterministic signed 64-bit advisory lock key derived from a namespace + name. */
export function advisoryLockKey(namespace: string, key: string): string {
  const hash = createHash('sha256').update(namespace).update('\0').update(key).digest();
  return hash.readBigInt64BE(0).toString();
}

export const POSTGRES_MIGRATIONS: readonly PostgresMigration[] = [
  {
    version: 1,
    name: '001_phase1_devices_and_journal',
    statements(rawSchema: string): readonly string[] {
      const t = postgresTables(rawSchema);
      return [
        `CREATE TABLE IF NOT EXISTS ${t.deviceSettings} (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.deviceInvitations} (
          hash TEXT PRIMARY KEY,
          expires BIGINT NOT NULL,
          owner_id TEXT,
          redeemed_at BIGINT
        )`,
        `CREATE INDEX IF NOT EXISTS pier_device_invitations_expires_idx ON ${t.deviceInvitations}(expires)`,
        `CREATE TABLE IF NOT EXISTS ${t.devices} (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          pair_hash TEXT,
          owner_id TEXT,
          platform TEXT,
          node_version TEXT,
          last_seen TEXT,
          sessions TEXT NOT NULL DEFAULT '[]',
          issues TEXT NOT NULL DEFAULT '[]'
        )`,
        `CREATE INDEX IF NOT EXISTS pier_devices_owner_idx ON ${t.devices}(owner_id)`,
        `CREATE TABLE IF NOT EXISTS ${t.remoteOperations} (
          id TEXT PRIMARY KEY,
          device TEXT NOT NULL,
          session TEXT NOT NULL,
          digest TEXT NOT NULL,
          recorded_at TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.journalSettings} (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.accessLinks} (
          digest TEXT PRIMARY KEY,
          expires BIGINT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.browserGrants} (
          digest TEXT PRIMARY KEY,
          expires BIGINT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.passwordAuth} (
          id SMALLINT PRIMARY KEY CHECK (id = 1),
          verifier TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.passwordSessions} (
          digest TEXT PRIMARY KEY,
          expires BIGINT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.passwordAttempts} (
          id BIGSERIAL PRIMARY KEY,
          at BIGINT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_password_attempts_at_idx ON ${t.passwordAttempts}(at)`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionShares} (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('read-only', 'reply')),
          verifier TEXT NOT NULL,
          expires BIGINT,
          created_at TEXT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_session_shares_session_idx ON ${t.sessionShares}(session_id)`,
        `CREATE TABLE IF NOT EXISTS ${t.shareSessions} (
          digest TEXT PRIMARY KEY,
          share_id TEXT NOT NULL REFERENCES ${t.sessionShares}(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('read-only', 'reply')),
          expires BIGINT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_share_sessions_share_idx ON ${t.shareSessions}(share_id)`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionGrants} (
          id TEXT PRIMARY KEY,
          digest TEXT UNIQUE NOT NULL,
          session_id TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('read-only', 'reply')),
          subject TEXT,
          expires BIGINT NOT NULL,
          created_at TEXT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_session_grants_session_idx ON ${t.sessionGrants}(session_id)`,
        `CREATE TABLE IF NOT EXISTS ${t.sends} (
          id TEXT PRIMARY KEY,
          session TEXT NOT NULL,
          cwd TEXT NOT NULL,
          kind TEXT NOT NULL,
          digest TEXT NOT NULL,
          state TEXT NOT NULL,
          result TEXT,
          created TEXT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_sends_submitted_idx ON ${t.sends}(session) WHERE state = 'submitted'`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionMcp} (
          source TEXT NOT NULL,
          native_id TEXT NOT NULL,
          access TEXT NOT NULL CHECK (access IN ('read', 'read-write')),
          PRIMARY KEY (source, native_id)
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionProviders} (
          source TEXT NOT NULL,
          native_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          PRIMARY KEY (source, native_id)
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionPermissions} (
          session_id TEXT PRIMARY KEY,
          permission_mode TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionPermissionLocks} (
          session_id TEXT PRIMARY KEY,
          max_permission_mode TEXT NOT NULL,
          locked_at TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionIsolation} (
          session_id TEXT PRIMARY KEY,
          visibility TEXT NOT NULL DEFAULT 'normal' CHECK (visibility IN ('normal', 'hidden')),
          ephemeral BOOLEAN NOT NULL DEFAULT FALSE,
          delegated_owner_id TEXT,
          updated_at TEXT NOT NULL
        )`,
      ];
    },
  },
  {
    version: 3,
    name: '003_session_titles',
    statements(rawSchema: string): readonly string[] {
      const t = postgresTables(rawSchema);
      return [
        `CREATE TABLE IF NOT EXISTS ${t.sessionTitles} (
          session_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
      ];
    },
  },
  {
    version: 4,
    name: '004_device_maintenance',
    statements(schema) {
      return [
        `ALTER TABLE ${postgresTables(schema).devices} ADD COLUMN IF NOT EXISTS maintenance TEXT`,
      ];
    },
  },
  {
    version: 5,
    name: '005_session_provider_quota_scope',
    statements(schema) {
      return [
        `ALTER TABLE ${postgresTables(schema).sessionProviders} ADD COLUMN IF NOT EXISTS quota_scope TEXT`,
      ];
    },
  },
  {
    version: 7,
    name: '007_journal_instance_leases',
    statements(schema) {
      const t = postgresTables(schema);
      return [
        `ALTER TABLE ${t.sends} ADD COLUMN IF NOT EXISTS owner_instance_id TEXT`,
        `ALTER TABLE ${t.sends} ADD COLUMN IF NOT EXISTS lease_expires_at BIGINT`,
      ];
    },
  },
  {
    // v9/v10 are owned by the integration line (009_event_live_input / 010_stream_ends);
    // keep this migration globally unique at v11 for the joint migration table.
    version: 11,
    name: '011_session_permission_revision',
    statements(schema) {
      const t = postgresTables(schema);
      return [
        `ALTER TABLE ${t.sessionPermissions} ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 0`,
      ];
    },
  },
  {
    version: 12,
    name: '012_hub_uplinks',
    statements(schema) {
      const t = postgresTables(schema);
      return [
        `ALTER TABLE ${t.deviceInvitations} ADD COLUMN IF NOT EXISTS console_url TEXT`,
        `CREATE TABLE IF NOT EXISTS ${t.hubUplinks} (
          id TEXT PRIMARY KEY,
          hub_id TEXT NOT NULL UNIQUE,
          origin TEXT NOT NULL UNIQUE,
          device_id TEXT NOT NULL,
          token TEXT NOT NULL,
          pin TEXT,
          name TEXT,
          console_url TEXT,
          enabled BOOLEAN NOT NULL DEFAULT TRUE,
          policy_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          event_epoch TEXT,
          event_cursor BIGINT
        )`,
      ];
    },
  },
  {
    version: 13,
    name: '013_session_message_queue',
    statements(schema) {
      const t = postgresTables(schema);
      return [
        `CREATE TABLE IF NOT EXISTS ${t.sessionMessageQueue} (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          request_id TEXT NOT NULL UNIQUE,
          owner_id TEXT,
          seq BIGINT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'dispatching', 'delivered', 'cancelled', 'failed')),
          error_code TEXT,
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS pier_session_message_queue_session_status_seq_idx
          ON ${t.sessionMessageQueue}(session_id, status, seq)`,
        `CREATE INDEX IF NOT EXISTS pier_session_message_queue_status_updated_idx
          ON ${t.sessionMessageQueue}(status, updated_at)`,
      ];
    },
  },
  {
    version: 14,
    name: '014_session_read_cursors',
    statements(schema) {
      const t = postgresTables(schema);
      return [
        `CREATE TABLE IF NOT EXISTS ${t.sessionReadCursors} (
          principal_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          read_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (principal_id, session_id)
        )`,
        `CREATE INDEX IF NOT EXISTS pier_session_read_cursors_principal_updated_idx
          ON ${t.sessionReadCursors}(principal_id, updated_at)`,
      ];
    },
  },
  {
    version: 15,
    name: '015_plugin_state_kv',
    statements(schema) {
      const t = postgresTables(schema);
      return [
        `CREATE TABLE IF NOT EXISTS ${t.pluginStateKv} (
          principal_id TEXT NOT NULL,
          plugin_id TEXT NOT NULL,
          state_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision BIGINT NOT NULL DEFAULT 1,
          PRIMARY KEY (principal_id, plugin_id)
        )`,
        `CREATE INDEX IF NOT EXISTS pier_plugin_state_kv_principal_updated_idx
          ON ${t.pluginStateKv}(principal_id, updated_at)`,
      ];
    },
  },
  {
    version: 16,
    name: '016_session_search_index',
    statements(schema) {
      const t = postgresTables(schema);
      return [
        `CREATE TABLE IF NOT EXISTS ${t.sessionSearchSessions} (
          session_id TEXT PRIMARY KEY,
          session_updated_at TEXT NOT NULL,
          message_count INTEGER NOT NULL,
          indexed_at TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ${t.sessionSearchMessages} (
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
          created_at TEXT NOT NULL,
          content TEXT NOT NULL,
          PRIMARY KEY (session_id, message_id)
        )`,
        `CREATE INDEX IF NOT EXISTS pier_session_search_messages_session_created_idx
          ON ${t.sessionSearchMessages}(session_id, created_at DESC)`,
      ];
    },
  },
  {
    version: 17,
    name: '017_sends_claim_token_and_route_claims',
    statements(schema) {
      const t = postgresTables(schema);
      return [
        `ALTER TABLE ${t.sends} ADD COLUMN IF NOT EXISTS claim_token TEXT`,
        `ALTER TABLE ${t.remoteOperations} ADD COLUMN IF NOT EXISTS active_claims INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE ${t.remoteOperations} ADD COLUMN IF NOT EXISTS confirmed BOOLEAN NOT NULL DEFAULT TRUE`,
      ];
    },
  },
  {
    version: 18,
    name: '018_session_search_monotonic_version_and_ordering',
    statements(schema) {
      const t = postgresTables(schema);
      const isoPattern =
        '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$';
      return [
        `ALTER TABLE ${t.sessionSearchSessions} ADD COLUMN IF NOT EXISTS session_updated_at_ms BIGINT NOT NULL DEFAULT 0`,
        `ALTER TABLE ${t.sessionSearchSessions} ADD COLUMN IF NOT EXISTS content_fingerprint TEXT NOT NULL DEFAULT ''`,
        `ALTER TABLE ${t.sessionSearchSessions} ADD COLUMN IF NOT EXISTS index_version BIGINT NOT NULL DEFAULT 0`,
        `ALTER TABLE ${t.sessionSearchSessions} ADD COLUMN IF NOT EXISTS coverage TEXT NOT NULL DEFAULT 'full'`,
        `ALTER TABLE ${t.sessionSearchMessages} ADD COLUMN IF NOT EXISTS created_at_ms BIGINT NOT NULL DEFAULT 0`,
        `ALTER TABLE ${t.sessionSearchMessages} ADD COLUMN IF NOT EXISTS message_seq INTEGER NOT NULL DEFAULT 0`,
        `UPDATE ${t.sessionSearchMessages}
         SET created_at_ms = CASE
           WHEN created_at ~ '${isoPattern}'
           THEN FLOOR(EXTRACT(EPOCH FROM created_at::timestamptz) * 1000)::BIGINT
           ELSE 0
         END
         WHERE created_at_ms = 0 AND created_at <> ''`,
        `WITH ranked AS (
           SELECT
             session_id,
             message_id,
             (ROW_NUMBER() OVER (
               PARTITION BY session_id
               ORDER BY created_at_ms ASC, created_at ASC, message_id ASC
             ) - 1)::INTEGER AS seq
           FROM ${t.sessionSearchMessages}
         )
         UPDATE ${t.sessionSearchMessages} m
         SET message_seq = r.seq
         FROM ranked r
         WHERE m.session_id = r.session_id
           AND m.message_id = r.message_id`,
        `WITH msg_max AS (
           SELECT session_id, COALESCE(MAX(created_at_ms), 0) AS max_created_ms
           FROM ${t.sessionSearchMessages}
           GROUP BY session_id
         )
         UPDATE ${t.sessionSearchSessions} s
         SET
           session_updated_at_ms = CASE
             WHEN s.session_updated_at ~ '${isoPattern}'
             THEN FLOOR(EXTRACT(EPOCH FROM s.session_updated_at::timestamptz) * 1000)::BIGINT
             ELSE COALESCE(mm.max_created_ms, 0)
           END,
           coverage = CASE WHEN s.session_updated_at = '' THEN 'tail' ELSE 'full' END,
           index_version = CASE WHEN s.index_version = 0 AND s.message_count >= 0 THEN 1 ELSE s.index_version END
         FROM msg_max mm
         WHERE s.session_id = mm.session_id`,
        `UPDATE ${t.sessionSearchSessions}
         SET
           session_updated_at_ms = CASE
             WHEN session_updated_at ~ '${isoPattern}'
             THEN FLOOR(EXTRACT(EPOCH FROM session_updated_at::timestamptz) * 1000)::BIGINT
             ELSE 0
           END,
           coverage = CASE WHEN session_updated_at = '' THEN 'tail' ELSE 'full' END,
           index_version = CASE WHEN index_version = 0 AND message_count >= 0 THEN 1 ELSE index_version END
         WHERE session_updated_at_ms = 0 AND session_updated_at <> ''`,
        `CREATE INDEX IF NOT EXISTS pier_session_search_sessions_updated_idx
          ON ${t.sessionSearchSessions}(session_updated_at_ms DESC, session_id DESC)`,
        `CREATE INDEX IF NOT EXISTS pier_session_search_messages_session_order_idx
          ON ${t.sessionSearchMessages}(session_id, created_at_ms DESC, message_seq DESC, message_id DESC)`,
      ];
    },
  },
  {
    version: 19,
    name: '019_devices_last_verified_pin',
    statements(rawSchema: string): readonly string[] {
      const t = postgresTables(rawSchema);
      return [`ALTER TABLE ${t.devices} ADD COLUMN IF NOT EXISTS last_verified_pin TEXT`];
    },
  },
  {
    version: 20,
    name: '020_devices_and_invitations_verified_endpoint',
    statements(rawSchema: string): readonly string[] {
      const t = postgresTables(rawSchema);
      return [
        `ALTER TABLE ${t.devices} ADD COLUMN IF NOT EXISTS last_verified_origin TEXT`,
        `ALTER TABLE ${t.deviceInvitations} ADD COLUMN IF NOT EXISTS origin TEXT`,
        `ALTER TABLE ${t.deviceInvitations} ADD COLUMN IF NOT EXISTS pin TEXT`,
      ];
    },
  },
  {
    version: 21,
    name: '021_sends_active_operation_meta',
    statements(rawSchema: string): readonly string[] {
      const t = postgresTables(rawSchema);
      return [
        `ALTER TABLE ${t.sends} ADD COLUMN IF NOT EXISTS delivery_mode TEXT`,
        `ALTER TABLE ${t.sends} ADD COLUMN IF NOT EXISTS principal_id TEXT`,
      ];
    },
  },
  buildWebSessionsMigration((rawSchema) => postgresTables(rawSchema).webSessions),
  buildInputBindingsMigration(),
  buildSessionGroupsMigration((rawSchema) => postgresTables(rawSchema)),
  buildSessionGroupSyncIntentsMigration((rawSchema) => postgresTables(rawSchema)),
  buildSessionGroupSyncIntentsV27Migration((rawSchema) => postgresTables(rawSchema)),
];

/**
 * Execute all pending schema migrations atomically and idempotently.
 * Uses a schema-scoped PostgreSQL transactional advisory lock to serialize concurrent boots.
 */
export async function runPostgresMigrations(
  runInTransaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>,
  rawSchema?: string,
  migrations: readonly PostgresMigration[] = POSTGRES_MIGRATIONS,
): Promise<number[]> {
  const schema = validatePostgresSchema(rawSchema);
  const t = postgresTables(schema);
  const names = new Map<number, string>();
  for (const { version, name } of migrations) {
    if (names.has(version))
      throw new Error(
        `Duplicate PostgreSQL migration version ${version}: ${names.get(version)} and ${name}`,
      );
    names.set(version, name);
  }
  const lockKey = advisoryLockKey('ai-pier:migrations', schema);

  return runInTransaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
    if (schema !== 'public') {
      await tx.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
    }
    await tx.query(
      `CREATE TABLE IF NOT EXISTS ${t.migrations} (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
    );
    const appliedResult = await tx.query<{ version: number | string; name: string }>(
      `SELECT version, name FROM ${t.migrations} ORDER BY version ASC`,
    );
    const applied = new Set<number>();
    for (const row of appliedResult.rows) {
      const version = Number(row.version);
      const expected = names.get(version);
      if (expected !== undefined && expected !== row.name)
        throw new Error(
          `PostgreSQL migration version ${version} mismatch: recorded ${row.name}, expected ${expected}`,
        );
      applied.add(version);
    }
    const newlyApplied: number[] = [];

    const ordered = [...migrations].sort((a, b) => a.version - b.version);
    for (const migration of ordered) {
      if (applied.has(migration.version)) continue;
      for (const statement of migration.statements(schema)) {
        await tx.query(statement);
      }
      await tx.query(`INSERT INTO ${t.migrations} (version, name) VALUES ($1, $2)`, [
        migration.version,
        migration.name,
      ]);
      newlyApplied.push(migration.version);
    }
    return newlyApplied;
  });
}
