import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { migrateCaptainPostgresV2, migrateCaptainSqliteV2 } from './migrations-v2.ts';

export interface CaptainPgTables {
  migrations: string;
  meta: string;
  captains: string;
  generations: string;
  subjects: string;
  preferences: string;
  policies: string;
  triagePolicies: string;
  digestArchive: string;
  turns: string;
  routes: string;
  choices: string;
  inbox: string;
  triageQueue: string;
  cursors: string;
  outbox: string;
  watchCursors: string;
}

export function captainPgTables(schema: string): CaptainPgTables {
  return {
    migrations: `${schema}.pier_plugin_migrations`,
    meta: `${schema}.pier_captain_meta`,
    captains: `${schema}.pier_captain_captains`,
    generations: `${schema}.pier_captain_generations`,
    subjects: `${schema}.pier_captain_subjects`,
    preferences: `${schema}.pier_captain_preferences`,
    policies: `${schema}.pier_captain_policies`,
    triagePolicies: `${schema}.pier_captain_triage_policies`,
    digestArchive: `${schema}.pier_captain_digest_archive`,
    turns: `${schema}.pier_captain_turns`,
    routes: `${schema}.pier_captain_routes`,
    choices: `${schema}.pier_captain_choices`,
    inbox: `${schema}.pier_captain_inbox`,
    triageQueue: `${schema}.pier_captain_triage_queue`,
    cursors: `${schema}.pier_captain_cursors`,
    outbox: `${schema}.pier_captain_outbox`,
    watchCursors: `${schema}.pier_captain_watch_cursors`,
  };
}

export function migrateCaptainSqlite(db: DatabaseSync): void {
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS captain_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    INSERT OR IGNORE INTO captain_meta (key, value) VALUES ('revision', '1');

    CREATE TABLE IF NOT EXISTS captains (
      workspace_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      agent TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      cwd TEXT NOT NULL,
      session_id TEXT,
      generation INTEGER NOT NULL DEFAULT 1,
      scope_json TEXT NOT NULL,
      policy_revision INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, owner_id, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_captains_id ON captains(id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_captains_active_session
      ON captains(session_id) WHERE session_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS captain_generations (
      captain_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      create_request_id TEXT NOT NULL UNIQUE,
      session_id TEXT UNIQUE,
      state TEXT NOT NULL,
      seeded_at TEXT,
      retired_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (captain_id, generation)
    );

    CREATE TABLE IF NOT EXISTS captain_subjects (
      captain_id TEXT PRIMARY KEY,
      subject_id TEXT NOT NULL,
      subject_role TEXT NOT NULL,
      subject_metadata TEXT,
      captured_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS captain_preferences (
      workspace_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      default_captain_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, owner_id)
    );

    CREATE TABLE IF NOT EXISTS captain_policies (
      captain_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (captain_id, key)
    );

    CREATE TABLE IF NOT EXISTS captain_turns (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_turn_id TEXT NOT NULL,
      input_request_id TEXT NOT NULL UNIQUE,
      input_ref TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_captain_turns_lookup
      ON captain_turns(captain_id, generation, created_at DESC);

    CREATE TABLE IF NOT EXISTS captain_routes (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_turn_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      action TEXT NOT NULL,
      state TEXT NOT NULL,
      intent_ref TEXT NOT NULL,
      target_matter_id TEXT,
      target_session_id TEXT,
      request_id TEXT UNIQUE,
      receipt_json TEXT,
      error_code TEXT,
      error_message TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (captain_id, generation, source_turn_id, item_key)
    );
    CREATE INDEX IF NOT EXISTS idx_captain_routes_recent
      ON captain_routes(captain_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS captain_choices (
      id TEXT PRIMARY KEY,
      route_id TEXT NOT NULL,
      captain_id TEXT NOT NULL,
      source_turn_id TEXT NOT NULL,
      options_json TEXT NOT NULL,
      selected_option_id TEXT,
      reason TEXT NOT NULL,
      state TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_captain_choices_pending_route
      ON captain_choices(route_id) WHERE state = 'pending';

    CREATE TABLE IF NOT EXISTS captain_inbox (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      matter_id TEXT NOT NULL,
      matter_title TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source_turn_id TEXT NOT NULL,
      event_cursor INTEGER,
      bucket TEXT NOT NULL,
      priority TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail_ref TEXT,
      state TEXT NOT NULL,
      snooze_until TEXT,
      reply_request_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (captain_id, session_id, source_turn_id)
    );
    CREATE INDEX IF NOT EXISTS idx_captain_inbox_state
      ON captain_inbox(captain_id, state, created_at DESC);

    CREATE TABLE IF NOT EXISTS captain_triage_queue (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      state TEXT NOT NULL,
      available_at TEXT NOT NULL,
      batch_id TEXT,
      claim_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (captain_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_captain_triage_ready
      ON captain_triage_queue(captain_id, state, available_at ASC);

    CREATE TABLE IF NOT EXISTS captain_cursors (
      workspace_id TEXT NOT NULL,
      consumer TEXT NOT NULL,
      epoch TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, consumer)
    );

    CREATE TABLE IF NOT EXISTS captain_outbox (
      event_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  migrateCaptainSqliteV2(db);
}

export async function migrateCaptainPostgres(
  db: PluginPostgresDatabaseContext,
  tables: CaptainPgTables,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(`
      CREATE TABLE IF NOT EXISTS ${tables.migrations} (
        plugin_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (plugin_id, version)
      )
    `);
    const applied = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'captain' AND version = 1`,
    );
    if (applied.rows.length > 0) return;

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.meta} (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
    await tx.query(
      `INSERT INTO ${tables.meta} (key, value) VALUES ('revision', '1') ON CONFLICT (key) DO NOTHING`,
    );

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.captains} (
      workspace_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      agent TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      cwd TEXT NOT NULL,
      session_id TEXT,
      generation INTEGER NOT NULL DEFAULT 1,
      scope_json TEXT NOT NULL,
      policy_revision INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, owner_id, id)
    )`);
    await tx.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_pier_captain_captains_id ON ${tables.captains}(id)`,
    );
    await tx.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_pier_captain_captains_session ON ${tables.captains}(session_id) WHERE session_id IS NOT NULL`,
    );

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.generations} (
      captain_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      create_request_id TEXT NOT NULL UNIQUE,
      session_id TEXT UNIQUE,
      state TEXT NOT NULL,
      seeded_at TEXT,
      retired_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (captain_id, generation)
    )`);

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.subjects} (
      captain_id TEXT PRIMARY KEY,
      subject_id TEXT NOT NULL,
      subject_role TEXT NOT NULL,
      subject_metadata TEXT,
      captured_at TEXT NOT NULL
    )`);

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.preferences} (
      workspace_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      default_captain_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, owner_id)
    )`);

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.policies} (
      captain_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (captain_id, key)
    )`);

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.turns} (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_turn_id TEXT NOT NULL,
      input_request_id TEXT NOT NULL UNIQUE,
      input_ref TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_turns_lookup ON ${tables.turns}(captain_id, generation, created_at DESC)`,
    );

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.routes} (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_turn_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      action TEXT NOT NULL,
      state TEXT NOT NULL,
      intent_ref TEXT NOT NULL,
      target_matter_id TEXT,
      target_session_id TEXT,
      request_id TEXT UNIQUE,
      receipt_json TEXT,
      error_code TEXT,
      error_message TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (captain_id, generation, source_turn_id, item_key)
    )`);
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_routes_recent ON ${tables.routes}(captain_id, created_at DESC)`,
    );

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.choices} (
      id TEXT PRIMARY KEY,
      route_id TEXT NOT NULL,
      captain_id TEXT NOT NULL,
      source_turn_id TEXT NOT NULL,
      options_json TEXT NOT NULL,
      selected_option_id TEXT,
      reason TEXT NOT NULL,
      state TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    await tx.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_pier_captain_choices_pending_route ON ${tables.choices}(route_id) WHERE state = 'pending'`,
    );

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.inbox} (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      matter_id TEXT NOT NULL,
      matter_title TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source_turn_id TEXT NOT NULL,
      event_cursor BIGINT,
      bucket TEXT NOT NULL,
      priority TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail_ref TEXT,
      state TEXT NOT NULL,
      snooze_until TEXT,
      reply_request_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (captain_id, session_id, source_turn_id)
    )`);
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_inbox_state ON ${tables.inbox}(captain_id, state, created_at DESC)`,
    );

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.triageQueue} (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      state TEXT NOT NULL,
      available_at TEXT NOT NULL,
      batch_id TEXT,
      claim_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (captain_id, item_id)
    )`);
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_triage_ready ON ${tables.triageQueue}(captain_id, state, available_at ASC)`,
    );

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.cursors} (
      workspace_id TEXT NOT NULL,
      consumer TEXT NOT NULL,
      epoch TEXT NOT NULL,
      cursor BIGINT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, consumer)
    )`);

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.outbox} (
      event_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      revision BIGINT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);

    await tx.query(
      `INSERT INTO ${tables.migrations} (plugin_id, version, name)
       VALUES ('captain', 1, '001_captain_initial')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  });

  await migrateCaptainPostgresV2(db, tables);
}
