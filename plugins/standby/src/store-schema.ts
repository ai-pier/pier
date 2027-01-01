import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { ACTIVE_DUTY_STATUS_SQL, DUTY_MIGRATION_COLUMNS } from './store-helpers.ts';

export function migrateSqliteStandbySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS standby_policies (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      policy_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS standby_duties (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL DEFAULT 0,
      matter_id TEXT,
      target_kind TEXT NOT NULL,
      origin_session_id TEXT NOT NULL,
      standby_session_id TEXT NOT NULL,
      origin_channel_key TEXT NOT NULL,
      origin_label TEXT NOT NULL,
      standby_channel_key TEXT NOT NULL,
      standby_label TEXT NOT NULL,
      origin_agent TEXT NOT NULL,
      origin_provider TEXT NOT NULL,
      origin_model TEXT,
      origin_effort TEXT,
      standby_agent TEXT NOT NULL,
      standby_provider TEXT NOT NULL,
      standby_model TEXT,
      standby_effort TEXT,
      trust_domain TEXT,
      role_scope TEXT,
      group_id TEXT,
      status TEXT NOT NULL,
      switched_at TEXT NOT NULL,
      recovered_at TEXT,
      returned_at TEXT,
      last_reason TEXT,
      dismissed_return_at TEXT,
      pending_request_id TEXT,
      pending_action TEXT,
      pending_from_session_id TEXT,
      pending_target_channel_key TEXT,
      pending_target_label TEXT,
      pending_target_agent TEXT,
      pending_target_provider TEXT,
      pending_target_model TEXT,
      pending_target_effort TEXT,
      pending_reason TEXT,
      pending_previous_status TEXT,
      next_recovery_check_at TEXT,
      updated_at TEXT NOT NULL
    );
  `);

  const existingCols = new Set(
    (
      db.prepare('PRAGMA table_info(standby_duties)').all() as unknown as Array<{
        name: string;
      }>
    ).map((c) => c.name),
  );
  for (const [col, type] of DUTY_MIGRATION_COLUMNS) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE standby_duties ADD COLUMN ${col} ${type};`);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_standby_duties_status_updated
      ON standby_duties(status, updated_at DESC, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_standby_duties_origin_session
      ON standby_duties(origin_session_id, status);
    CREATE INDEX IF NOT EXISTS idx_standby_duties_standby_session
      ON standby_duties(standby_session_id, status);
    CREATE INDEX IF NOT EXISTS idx_standby_duties_matter
      ON standby_duties(matter_id, status);
    CREATE INDEX IF NOT EXISTS idx_standby_duties_next_recovery
      ON standby_duties(next_recovery_check_at)
      WHERE status = 'on_duty' AND next_recovery_check_at IS NOT NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_matter
      ON standby_duties(matter_id)
      WHERE matter_id IS NOT NULL AND status IN ${ACTIVE_DUTY_STATUS_SQL};
    CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_origin
      ON standby_duties(origin_session_id)
      WHERE status IN ${ACTIVE_DUTY_STATUS_SQL};
    CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_standby
      ON standby_duties(standby_session_id)
      WHERE standby_session_id <> '' AND status IN ${ACTIVE_DUTY_STATUS_SQL};

    CREATE TABLE IF NOT EXISTS standby_redirects (
      from_session_id TEXT PRIMARY KEY,
      to_session_id TEXT NOT NULL,
      root_session_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_standby_redirects_to
      ON standby_redirects(to_session_id);

    INSERT INTO standby_redirects (from_session_id, to_session_id, root_session_id, updated_at)
    SELECT origin_session_id, standby_session_id, origin_session_id, updated_at
    FROM standby_duties
    WHERE target_kind = 'session'
      AND status IN ('on_duty', 'origin_recovered')
      AND standby_session_id <> ''
      AND origin_session_id <> standby_session_id
    ON CONFLICT(from_session_id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS standby_events (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL,
      duty_id TEXT,
      session_id TEXT,
      matter_id TEXT,
      origin_channel_key TEXT,
      target_channel_key TEXT,
      reason TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_standby_events_created
      ON standby_events(created_at DESC, seq DESC);

    CREATE TABLE IF NOT EXISTS standby_worker_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      state_json TEXT,
      updated_at TEXT NOT NULL
    );
  `);
}

export interface PostgresStandbyTables {
  policiesTable: string;
  dutiesTable: string;
  dutiesSeq: string;
  redirectsTable: string;
  eventsTable: string;
  eventsSeq: string;
  workerStateTable: string;
}

export async function initPostgresStandbySchema(
  db: PluginPostgresDatabaseContext,
  tables: PostgresStandbyTables,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(`CREATE SEQUENCE IF NOT EXISTS ${tables.dutiesSeq}`);
    await tx.query(`CREATE SEQUENCE IF NOT EXISTS ${tables.eventsSeq}`);
    await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.policiesTable} (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        policy_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      )
    `);
    await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.dutiesTable} (
        id TEXT PRIMARY KEY,
        seq BIGINT NOT NULL DEFAULT nextval('${tables.dutiesSeq}'),
        matter_id TEXT,
        target_kind TEXT NOT NULL,
        origin_session_id TEXT NOT NULL,
        standby_session_id TEXT NOT NULL,
        origin_channel_key TEXT NOT NULL,
        origin_label TEXT NOT NULL,
        standby_channel_key TEXT NOT NULL,
        standby_label TEXT NOT NULL,
        origin_agent TEXT NOT NULL,
        origin_provider TEXT NOT NULL,
        origin_model TEXT,
        origin_effort TEXT,
        standby_agent TEXT NOT NULL,
        standby_provider TEXT NOT NULL,
        standby_model TEXT,
        standby_effort TEXT,
        trust_domain TEXT,
        role_scope TEXT,
        group_id TEXT,
        status TEXT NOT NULL,
        switched_at TEXT NOT NULL,
        recovered_at TEXT,
        returned_at TEXT,
        last_reason TEXT,
        dismissed_return_at TEXT,
        pending_request_id TEXT,
        pending_action TEXT,
        pending_from_session_id TEXT,
        pending_target_channel_key TEXT,
        pending_target_label TEXT,
        pending_target_agent TEXT,
        pending_target_provider TEXT,
        pending_target_model TEXT,
        pending_target_effort TEXT,
        pending_reason TEXT,
        pending_previous_status TEXT,
        next_recovery_check_at TEXT,
        updated_at TEXT NOT NULL
      )
    `);
    for (const [col, type] of DUTY_MIGRATION_COLUMNS) {
      await tx.query(`ALTER TABLE ${tables.dutiesTable} ADD COLUMN IF NOT EXISTS ${col} ${type}`);
    }
    await tx.query(`
      CREATE INDEX IF NOT EXISTS idx_standby_duties_status_updated
        ON ${tables.dutiesTable}(status, updated_at DESC, seq DESC)
    `);
    await tx.query(`
      CREATE INDEX IF NOT EXISTS idx_standby_duties_origin_session
        ON ${tables.dutiesTable}(origin_session_id, status)
    `);
    await tx.query(`
      CREATE INDEX IF NOT EXISTS idx_standby_duties_standby_session
        ON ${tables.dutiesTable}(standby_session_id, status)
    `);
    await tx.query(`
      CREATE INDEX IF NOT EXISTS idx_standby_duties_matter
        ON ${tables.dutiesTable}(matter_id, status)
    `);
    await tx.query(`
      CREATE INDEX IF NOT EXISTS idx_standby_duties_next_recovery
        ON ${tables.dutiesTable}(next_recovery_check_at)
        WHERE status = 'on_duty' AND next_recovery_check_at IS NOT NULL
    `);
    await tx.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_matter
        ON ${tables.dutiesTable}(matter_id)
        WHERE matter_id IS NOT NULL AND status IN ${ACTIVE_DUTY_STATUS_SQL}
    `);
    await tx.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_origin
        ON ${tables.dutiesTable}(origin_session_id)
        WHERE status IN ${ACTIVE_DUTY_STATUS_SQL}
    `);
    await tx.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_standby
        ON ${tables.dutiesTable}(standby_session_id)
        WHERE standby_session_id <> '' AND status IN ${ACTIVE_DUTY_STATUS_SQL}
    `);
    await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.redirectsTable} (
        from_session_id TEXT PRIMARY KEY,
        to_session_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    await tx.query(`
      CREATE INDEX IF NOT EXISTS idx_standby_redirects_to
        ON ${tables.redirectsTable}(to_session_id)
    `);
    await tx.query(`
      INSERT INTO ${tables.redirectsTable} (from_session_id, to_session_id, root_session_id, updated_at)
      SELECT origin_session_id, standby_session_id, origin_session_id, updated_at
      FROM ${tables.dutiesTable}
      WHERE target_kind = 'session'
        AND status IN ('on_duty', 'origin_recovered')
        AND standby_session_id <> ''
        AND origin_session_id <> standby_session_id
      ON CONFLICT(from_session_id) DO NOTHING
    `);
    await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.eventsTable} (
        id TEXT PRIMARY KEY,
        seq BIGINT NOT NULL DEFAULT nextval('${tables.eventsSeq}'),
        kind TEXT NOT NULL,
        duty_id TEXT,
        session_id TEXT,
        matter_id TEXT,
        origin_channel_key TEXT,
        target_channel_key TEXT,
        reason TEXT,
        detail TEXT,
        created_at TEXT NOT NULL
      )
    `);
    await tx.query(`
      CREATE INDEX IF NOT EXISTS idx_standby_events_created
        ON ${tables.eventsTable}(created_at DESC, seq DESC)
    `);
    await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.workerStateTable} (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state_json TEXT,
        updated_at TEXT NOT NULL
      )
    `);
  });
}
