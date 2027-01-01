import { coordinatorColumns } from './store-intake.ts';
import { createHash, randomBytes } from 'node:crypto';
import { migrateBootstrapOpsPostgresV33 } from './store-bootstrap-ops.ts';
import { migrateSessionGroupSyncPostgresV36 } from './store-session-group-sync.ts';
import {
  migrateEscalationAlertPostgresV34,
  migrateEscalationAlertStatePostgresV35,
} from './store-escalation-alerts.ts';
import { migrateSettingsPostgres } from './settings-migration.ts';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { matterLimits } from './model.ts';
import { extractLegacyHandledRequestIds } from './rearm-meta.ts';
import {
  migrateDirectoryCallClaimsPostgresV28,
  migrateDirectoryIdempotencyPostgresV27,
  migrateDirectoryPostgresV14,
} from './store-directory-postgres.ts';
import { migrateGlobalMemoryPostgresV15 } from './store-global-memory-postgres.ts';
import {
  migrateSettlementEpochIndexesPostgresV24,
  migrateSettlementEpochIndexesPostgresV25,
  migrateSettlementEpochIndexesPostgresV26,
} from './store-delegation-settlement.ts';
import {
  migrateCompactAndAttentionIndexesPostgresV29,
  migrateCompactAndAttentionIndexesPostgresV30,
  migrateCompactAndAttentionIndexesPostgresV31,
} from './store-compact-snapshot.ts';

export { PostgresMatterMemoryStore } from './store-postgres-memory.ts';

const VALID_SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/i;

export interface PostgresMattersTables {
  readonly schema: string;
  readonly migrations: string;
  readonly settings: string;
  readonly matters: string;
  readonly grants: string;
  readonly sessions: string;
  readonly memory: string;
  readonly projectRoots: string;
  readonly coordinators: string;
  readonly intakes: string;
  readonly intakeRoots: string;
  readonly delegationInputs: string;
  readonly delegationHandledRequests: string;
  readonly delegations: string;
  readonly habitLearning: string;
  readonly externalCoordinators: string;
  readonly directoryCalls: string;
  readonly directoryCallClaims: string;
  readonly globalMemory: string;
  readonly globalMemorySync: string;
  readonly isoEpochMsFn: string;
  readonly isoEpochMsIntFn: string;
}

export function postgresMattersTables(rawSchema: string): PostgresMattersTables {
  const schema = rawSchema.trim();
  if (!VALID_SCHEMA_RE.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema "${rawSchema}" for matters plugin`);
  }
  const q = (table: string) => `"${schema}"."${table}"`;
  return {
    schema,
    migrations: q('pier_plugin_migrations'),
    settings: q('pier_matters_settings'),
    matters: q('pier_matters'),
    grants: q('pier_matters_grants'),
    sessions: q('pier_matters_sessions'),
    memory: q('pier_matters_memory'),
    projectRoots: q('pier_matters_project_roots'),
    coordinators: q('pier_matters_coordinators'),
    intakes: q('pier_matters_intakes'),
    intakeRoots: q('pier_matters_intake_roots'),
    delegationInputs: q('pier_matters_delegation_inputs'),
    delegationHandledRequests: q('pier_matters_delegation_handled_requests'),
    delegations: q('pier_matters_delegations'),
    habitLearning: q('pier_matters_habit_learning'),
    externalCoordinators: q('matter_external_coordinators'),
    directoryCalls: q('matter_directory_calls'),
    directoryCallClaims: q('matter_directory_call_claims'),
    globalMemory: q('matter_global_memory'),
    globalMemorySync: q('matter_global_memory_sync'),
    isoEpochMsFn: q('pier_matters_iso_epoch_ms'),
    isoEpochMsIntFn: q('pier_matters_iso_epoch_ms_v2'),
  };
}

function advisoryLockKey(namespace: string, scope: string): string {
  const digest = createHash('sha256').update(`${namespace}:${scope}`).digest();
  return digest.readBigInt64BE(0).toString();
}

/**
 * Run idempotent PostgreSQL DDL migrations for the `matters` plugin and return the durable
 * HMAC grant signing key stored in `pier_matters_settings`.
 */
export async function migrateMattersPostgresSchema(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
): Promise<string> {
  const lockKey = advisoryLockKey('ai-pier:plugin:matters:migrations', tables.schema);
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
    if (tables.schema !== 'public') {
      await tx.query(`CREATE SCHEMA IF NOT EXISTS "${tables.schema}"`);
    }
    await tx.query(
      `CREATE TABLE IF NOT EXISTS ${tables.migrations} (
        plugin_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (plugin_id, version)
      )`,
    );
    const applied = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 1`,
    );
    if (applied.rows.length === 0) {
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${tables.settings} (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`,
      );
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${tables.matters} (
          id TEXT PRIMARY KEY,
          parent_id TEXT REFERENCES ${tables.matters}(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
          owner_id TEXT,
          scope_key TEXT,
          default_max_auto_rounds INTEGER NOT NULL DEFAULT ${matterLimits.defaultMaxAutoRounds},
          auto_wake_supervisors BOOLEAN NOT NULL DEFAULT TRUE,
          default_permission_mode TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_parent ON ${tables.matters}(parent_id)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_owner ON ${tables.matters}(owner_id)`,
      );
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${tables.grants} (
          id TEXT PRIMARY KEY,
          digest TEXT UNIQUE NOT NULL,
          matter_id TEXT NOT NULL REFERENCES ${tables.matters}(id) ON DELETE CASCADE,
          mode TEXT NOT NULL CHECK(mode IN ('read-only','collaborate')),
          subject TEXT,
          issued_by TEXT,
          expires BIGINT NOT NULL,
          created_at TEXT NOT NULL
        )`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_grants_matter ON ${tables.grants}(matter_id)`,
      );
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${tables.sessions} (
          session_id TEXT PRIMARY KEY,
          matter_id TEXT NOT NULL REFERENCES ${tables.matters}(id) ON DELETE CASCADE,
          role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','coordinator')),
          context_mode TEXT NOT NULL DEFAULT 'organize' CHECK(context_mode IN ('organize','collaborate')),
          summary TEXT,
          tags_json TEXT,
          work_state TEXT NOT NULL DEFAULT 'active' CHECK(work_state IN ('active','done','archived')),
          last_digest TEXT,
          last_reply_at TEXT,
          last_reply_preview TEXT,
          indexed_session_updated_at TEXT,
          indexed_at TEXT,
          indexed_by TEXT,
          introduced_signature TEXT,
          introduced_request_id TEXT,
          joined_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_sessions_matter ON ${tables.sessions}(matter_id)`,
      );
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${tables.memory} (
          id TEXT PRIMARY KEY,
          matter_id TEXT NOT NULL REFERENCES ${tables.matters}(id) ON DELETE CASCADE,
          key TEXT NOT NULL,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          updated_by TEXT,
          updated_at TEXT NOT NULL,
          UNIQUE(matter_id, key)
        )`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_memory_matter ON ${tables.memory}(matter_id)`,
      );
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${tables.delegations} (
          id TEXT PRIMARY KEY,
          matter_id TEXT NOT NULL REFERENCES ${tables.matters}(id) ON DELETE CASCADE,
          supervisor_session_id TEXT NOT NULL,
          child_session_id TEXT NOT NULL,
          goal TEXT NOT NULL,
          acceptance_criteria TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','reviewing','waiting-approval','needs-human','paused-by-human','completed','cancelled')),
          auto_rounds INTEGER NOT NULL DEFAULT 0,
          max_auto_rounds INTEGER NOT NULL DEFAULT ${matterLimits.defaultMaxAutoRounds},
          last_child_activity TEXT,
          last_summary TEXT,
          escalation_json TEXT,
          pending_callback BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        )`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_matter ON ${tables.delegations}(matter_id)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_supervisor ON ${tables.delegations}(supervisor_session_id)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_child ON ${tables.delegations}(child_session_id)`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 1, '001_matters_initial')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV2 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 2`,
    );
    if (appliedV2.rows.length === 0) {
      await tx.query(
        `ALTER TABLE ${tables.delegations}
           ADD COLUMN IF NOT EXISTS escalation_revision INTEGER NOT NULL DEFAULT 0`,
      );
      await tx.query(
        `ALTER TABLE ${tables.delegations}
           ADD COLUMN IF NOT EXISTS escalation_claim_request_id TEXT`,
      );
      await tx.query(
        `UPDATE ${tables.delegations}
            SET escalation_revision = 1
          WHERE escalation_revision = 0 AND (status = 'needs-human' OR escalation_json IS NOT NULL)`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 2, '002_matters_escalation_resolve')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV3 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 3`,
    );
    if (appliedV3.rows.length === 0) {
      // Parity with the SQLite backfill: bare needs-human rows without an escalation payload
      // (e.g. direct status transitions) must start from a valid revision baseline.
      await tx.query(
        `UPDATE ${tables.delegations}
            SET escalation_revision = 1
          WHERE escalation_revision = 0 AND status = 'needs-human'`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 3, '003_matters_needs_human_revision_backfill')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV4 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 4`,
    );
    if (!appliedV4.rows.length) {
      await tx.query(`ALTER TABLE ${tables.delegations}
        ADD COLUMN callback_revision BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN callback_json TEXT`);
      await tx.query(`CREATE INDEX idx_pier_matters_callbacks ON ${tables.delegations}(supervisor_session_id)
        WHERE status IN ('reviewing','waiting-approval') AND (pending_callback OR callback_json IS NOT NULL)`);
      await tx.query(`INSERT INTO ${tables.migrations} (plugin_id, version, name)
        VALUES ('matters', 4, '004_matters_callback_delivery')`);
    }
    const appliedV5 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 5`,
    );
    if (!appliedV5.rows.length) {
      await tx.query(
        `ALTER TABLE ${tables.sessions}
           ADD COLUMN IF NOT EXISTS handed_over_to TEXT`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 5, '005_matters_coordinator_handover')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    // Pre-release convergence builds used version 6 for what is now migration 11.
    const appliedV6 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 6
         AND name = '006_matters_context_receipt_batching'`,
    );
    if (!appliedV6.rows.length) {
      await tx.query(
        `ALTER TABLE ${tables.matters}
           ADD COLUMN IF NOT EXISTS callback_batch_window_ms INTEGER NOT NULL DEFAULT 0`,
      );
      await tx.query(
        `ALTER TABLE ${tables.matters}
           ADD COLUMN IF NOT EXISTS context_packs_json TEXT`,
      );
      await tx.query(
        `ALTER TABLE ${tables.sessions}
           ADD COLUMN IF NOT EXISTS receipt_json TEXT`,
      );
      await tx.query(
        `ALTER TABLE ${tables.delegations}
           ADD COLUMN IF NOT EXISTS receipt_json TEXT`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 6, '006_matters_context_receipt_batching')
         ON CONFLICT (plugin_id, version) DO UPDATE SET name = EXCLUDED.name`,
      );
    }
    const appliedV7 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 7`,
    );
    if (!appliedV7.rows.length) {
      await tx.query(
        `ALTER TABLE ${tables.delegations}
           ADD COLUMN IF NOT EXISTS pending_since TEXT`,
      );
      await tx.query(
        `UPDATE ${tables.delegations}
            SET pending_since = updated_at
          WHERE pending_callback = TRUE AND pending_since IS NULL`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 7, '007_matters_delegation_pending_since')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV8 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 8`,
    );
    if (!appliedV8.rows.length) {
      await tx.query(
        `UPDATE ${tables.delegations}
            SET pending_since = updated_at
          WHERE pending_callback = TRUE AND pending_since IS NULL`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 8, '008_matters_pending_since_backfill')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV9 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 9`,
    );
    if (!appliedV9.rows.length) {
      await tx.query(
        `ALTER TABLE ${tables.matters}
           ADD COLUMN IF NOT EXISTS source_group_key TEXT`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_source_group_key
           ON ${tables.matters}(source_group_key)`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 9, '009_matters_source_group_key')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV10 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 10`,
    );
    if (!appliedV10.rows.length) {
      await tx.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_pier_matters_source_group_scoped_uniq
           ON ${tables.matters}(COALESCE(owner_id, ''), COALESCE(scope_key, ''), source_group_key)
           WHERE source_group_key IS NOT NULL`,
      );
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${tables.habitLearning} (
          matter_id TEXT PRIMARY KEY REFERENCES ${tables.matters}(id) ON DELETE CASCADE,
          operation_id TEXT NOT NULL,
          session_id TEXT,
          status TEXT NOT NULL CHECK(status IN ('starting','running','completed','failed')),
          error_message TEXT,
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 10, '010_matters_native_group_atomics')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV11 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 11`,
    );
    if (!appliedV11.rows.length) {
      await tx.query(`ALTER TABLE ${tables.delegations}
        ADD COLUMN IF NOT EXISTS dispatch_mode TEXT NOT NULL DEFAULT 'work',
        ADD COLUMN IF NOT EXISTS cwd TEXT,
        ADD COLUMN IF NOT EXISTS device_id TEXT,
        ADD COLUMN IF NOT EXISTS target_delegation_id TEXT,
        ADD COLUMN IF NOT EXISTS worktree_managed BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS worktree_path TEXT,
        ADD COLUMN IF NOT EXISTS worktree_branch TEXT,
        ADD COLUMN IF NOT EXISTS worktree_repo_root TEXT,
        ADD COLUMN IF NOT EXISTS worktree_base_branch TEXT,
        ADD COLUMN IF NOT EXISTS worktree_base_commit TEXT,
        ADD COLUMN IF NOT EXISTS input_rev INTEGER NOT NULL DEFAULT 1`);
      await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.projectRoots} (
        matter_id TEXT NOT NULL REFERENCES ${tables.matters}(id) ON DELETE CASCADE,
        root_key TEXT NOT NULL, display_path TEXT NOT NULL, added_at TEXT NOT NULL,
        added_by_request_id TEXT, PRIMARY KEY(matter_id, root_key)
      )`);
      await tx.query(
        `CREATE INDEX IF NOT EXISTS pier_matters_root_lookup ON ${tables.projectRoots}(root_key)`,
      );
      await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.intakes} (
        request_id TEXT PRIMARY KEY, session_id TEXT UNIQUE, cwd TEXT NOT NULL, root_key TEXT,
        decision TEXT, pending_json TEXT, target_matter_id TEXT, duplicate_session_id TEXT,
        created_matter_id TEXT, created_title TEXT, suggestion_json TEXT, suggestion_shown_at TEXT,
        suggestion_dismissed_at TEXT, undone_at TEXT, locked_standalone BOOLEAN NOT NULL DEFAULT FALSE,
        input_rev INTEGER NOT NULL DEFAULT 0, manual_override BOOLEAN NOT NULL DEFAULT FALSE,
        pending_wakeup_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`);
      await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.intakeRoots} (
        request_id TEXT NOT NULL REFERENCES ${tables.intakes}(request_id) ON DELETE CASCADE,
        matter_id TEXT NOT NULL REFERENCES ${tables.matters}(id) ON DELETE CASCADE,
        root_key TEXT NOT NULL, PRIMARY KEY(request_id, matter_id, root_key)
      )`);
      await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.delegationInputs} (
        delegation_id TEXT NOT NULL REFERENCES ${tables.delegations}(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL, state TEXT NOT NULL, delivery TEXT, turn_id TEXT,
        queued_id TEXT, client_message_id TEXT, text_preview TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY(delegation_id, request_id)
      )`);
      await tx.query(`INSERT INTO ${tables.migrations} (plugin_id, version, name)
        VALUES ('matters', 11, '011_matters_experimental_settings_and_inputs')
        ON CONFLICT (plugin_id, version) DO NOTHING`);
    }
    await tx.query(
      `CREATE INDEX IF NOT EXISTS pier_matters_intake_created ON ${tables.intakes}(created_matter_id)`,
    );
    await tx.query(
      `CREATE INDEX IF NOT EXISTS pier_matters_intake_refs ON ${tables.intakeRoots}(matter_id,root_key)`,
    );
    await tx.query(`CREATE INDEX IF NOT EXISTS pier_matters_intake_active ON ${tables.intakes}(updated_at)
      WHERE NOT manual_override AND undone_at IS NULL AND decision IS NOT NULL`);
    const appliedV12 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 12`,
    );
    if (!appliedV12.rows.length) {
      await tx.query(
        `ALTER TABLE ${tables.sessions}
           ADD COLUMN IF NOT EXISTS pending_hint_addon TEXT`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 12, '012_matters_session_pending_hint_addon')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV13 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 13`,
    );
    if (!appliedV13.rows.length) {
      await tx.query(`ALTER TABLE ${tables.intakes} ADD COLUMN IF NOT EXISTS created_summary TEXT`);
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 13, '013_matters_intake_created_summary')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    await migrateDirectoryPostgresV14(tx, tables);
    await migrateGlobalMemoryPostgresV15(tx, tables);
    const appliedV16 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 16`,
    );
    if (!appliedV16.rows.length) {
      await tx.query(
        `ALTER TABLE ${tables.matters}
           ADD COLUMN IF NOT EXISTS default_stall_timeout_ms INTEGER NOT NULL DEFAULT 0,
           ADD COLUMN IF NOT EXISTS stall_escalation_alerts INTEGER`,
      );
      await tx.query(
        `ALTER TABLE ${tables.delegations}
           ADD COLUMN IF NOT EXISTS done_when_json TEXT,
           ADD COLUMN IF NOT EXISTS stall_timeout_ms INTEGER,
           ADD COLUMN IF NOT EXISTS stall_watchdog_json TEXT`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_active
           ON ${tables.delegations}(status)
           WHERE status = 'active'`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 16, '016_matters_watchdog_and_done_when')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    for (const [version, name, ddl] of [
      [
        17,
        '017_matters_sort_order',
        `ALTER TABLE ${tables.matters} ADD COLUMN IF NOT EXISTS sort_order INTEGER`,
      ],
      [
        18,
        '018_matters_delegation_close_reason_and_rearm_meta',
        `ALTER TABLE ${tables.delegations} ADD COLUMN IF NOT EXISTS close_reason TEXT, ADD COLUMN IF NOT EXISTS rearm_meta_json TEXT`,
      ],
      [
        19,
        '019_matters_delegation_handled_requests',
        `CREATE TABLE IF NOT EXISTS ${tables.delegationHandledRequests} (
          delegation_id TEXT NOT NULL REFERENCES ${tables.delegations}(id) ON DELETE CASCADE,
          request_id TEXT NOT NULL,
          handled_at TEXT NOT NULL,
          PRIMARY KEY (delegation_id, request_id)
        )`,
      ],
    ] as const) {
      const applied = await tx.query(
        `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = $1`,
        [version],
      );
      if (!applied.rows.length) {
        await tx.query(ddl);
        await tx.query(
          `INSERT INTO ${tables.migrations} (plugin_id, version, name) VALUES ('matters', $1, $2) ON CONFLICT (plugin_id, version) DO NOTHING`,
          [version, name],
        );
      }
    }
    const appliedV20 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 20`,
    );
    if (!appliedV20.rows.length) {
      const legacyRows = await tx.query<{ id: string; rearm_meta_json: string }>(
        `SELECT id, rearm_meta_json FROM ${tables.delegations} WHERE rearm_meta_json IS NOT NULL`,
      );
      const nowIso = new Date().toISOString();
      for (const row of legacyRows.rows) {
        const ids = extractLegacyHandledRequestIds(row.rearm_meta_json);
        if (!ids.length) continue;
        await tx.query(
          `INSERT INTO ${tables.delegationHandledRequests} (delegation_id, request_id, handled_at)
           SELECT $1, req_id, $3 FROM unnest($2::text[]) AS req_id
           ON CONFLICT (delegation_id, request_id) DO NOTHING`,
          [row.id, ids, nowIso],
        );
      }
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name) VALUES ('matters', 20, '020_matters_backfill_legacy_handled_requests') ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }
    const appliedV21 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 21`,
    );
    if (!appliedV21.rows.length) {
      await tx.query(`CREATE TABLE ${tables.coordinators} (${coordinatorColumns})`);
      await tx.query(
        `CREATE INDEX pier_matters_coordinator_claim ON ${tables.coordinators}(claim_id) WHERE claim_id IS NOT NULL`,
      );
      await tx.query(
        `ALTER TABLE ${tables.intakes} DROP CONSTRAINT IF EXISTS pier_matters_intakes_session_id_key`,
      );
      await tx.query(
        `CREATE INDEX pier_matters_intakes_session ON ${tables.intakes}(session_id, created_at DESC)`,
      );
      await tx.query(`ALTER TABLE ${tables.sessions} DROP CONSTRAINT pier_matters_sessions_pkey,
        ADD COLUMN focused BOOLEAN NOT NULL DEFAULT TRUE, ADD PRIMARY KEY(session_id, matter_id)`);
      await tx.query(
        `CREATE UNIQUE INDEX pier_matters_session_focus ON ${tables.sessions}(session_id) WHERE focused`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name) VALUES ('matters',21,'021_coordinator_sessions')`,
      );
    }
    const appliedV22 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 22`,
    );
    if (!appliedV22.rows.length) {
      await tx.query(
        `ALTER TABLE ${tables.intakes} ADD COLUMN IF NOT EXISTS initial_role_version TEXT`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name) VALUES ('matters',22,'022_intake_role_version')`,
      );
    }
    const appliedV23 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 23`,
    );
    if (!appliedV23.rows.length) {
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_matter_child_open
           ON ${tables.delegations}(matter_id, child_session_id)
           WHERE status NOT IN ('completed', 'cancelled')`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_matter_child_terminal
           ON ${tables.delegations}(
             matter_id,
             child_session_id,
             COALESCE(NULLIF(completed_at, ''), updated_at) DESC,
             updated_at DESC,
             created_at DESC,
             id ASC
           )
           WHERE status IN ('completed', 'cancelled')`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name)
         VALUES ('matters', 23, '023_delegations_settlement_indexes')`,
      );
    }
    await migrateSettlementEpochIndexesPostgresV24(tx, tables);
    await migrateSettlementEpochIndexesPostgresV25(tx, tables);
    await migrateSettlementEpochIndexesPostgresV26(tx, tables);
    await migrateDirectoryIdempotencyPostgresV27(tx, tables);
    await migrateDirectoryCallClaimsPostgresV28(tx, tables);
    await migrateCompactAndAttentionIndexesPostgresV29(tx, tables);
    await migrateCompactAndAttentionIndexesPostgresV30(tx, tables);
    await migrateCompactAndAttentionIndexesPostgresV31(tx, tables);
    const appliedV32 = await tx.query(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 32`,
    );
    if (!appliedV32.rows.length) {
      await tx.query(`ALTER TABLE ${tables.memory} ADD COLUMN IF NOT EXISTS progress_json TEXT`);
      await tx.query(
        `INSERT INTO ${tables.migrations} (plugin_id, version, name) VALUES ('matters',32,'032_progress_checkpoints')`,
      );
    }
    await migrateBootstrapOpsPostgresV33(tx, tables, db.schema);
    await migrateEscalationAlertPostgresV34(tx, tables);
    await migrateEscalationAlertStatePostgresV35(tx, tables);
    await migrateSessionGroupSyncPostgresV36(tx, tables, db.schema);
    await migrateSettingsPostgres(tx, tables.settings);
    await tx.query(
      `UPDATE ${tables.sessions} SET work_state = 'active', updated_at = $1 WHERE role = 'coordinator' AND work_state = 'done'`,
      [new Date().toISOString()],
    );
    await tx.query(
      `INSERT INTO ${tables.settings} (key, value) VALUES ('grant_signing_key', $1)
       ON CONFLICT (key) DO NOTHING`,
      [randomBytes(32).toString('base64url')],
    );
    const keyRes = await tx.query<{ value: string }>(
      `SELECT value FROM ${tables.settings} WHERE key = 'grant_signing_key'`,
    );
    const key = keyRes.rows[0]?.value;
    if (!key) throw new Error('Failed to load matters grant signing key from PostgreSQL');
    return key;
  });
}
