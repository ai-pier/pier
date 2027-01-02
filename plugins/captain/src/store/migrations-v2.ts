import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { CaptainPgTables } from './migrations.ts';

const INBOX_V2_COLUMNS: ReadonlyArray<{ name: string; sqlType: string }> = [
  { name: 'session_title', sqlType: 'TEXT' },
  { name: 'severity', sqlType: 'TEXT' },
  { name: 'source_kind', sqlType: 'TEXT' },
  { name: 'question', sqlType: 'TEXT' },
  { name: 'why_needs_user', sqlType: 'TEXT' },
  { name: 'evidence_json', sqlType: 'TEXT' },
  { name: 'options_json', sqlType: 'TEXT' },
  { name: 'triage_reason', sqlType: 'TEXT' },
  { name: 'verdict', sqlType: 'TEXT' },
];

const INBOX_V4_COLUMNS: ReadonlyArray<{ name: string; sqlType: string }> = [
  { name: 'peer_source_session_id', sqlType: 'TEXT' },
  { name: 'superseded_by_item_id', sqlType: 'TEXT' },
  { name: 'close_reason', sqlType: 'TEXT' },
];

const INBOX_V6_COLUMNS: ReadonlyArray<{ name: string; sqlType: string }> = [
  { name: 'source_message_id', sqlType: 'TEXT' },
  { name: 'dedupe_key', sqlType: 'TEXT' },
  { name: 'anchor_turn_id', sqlType: 'TEXT' },
];

const CAPTAIN_V5_COLUMNS: ReadonlyArray<{ name: string; sqlType: string }> = [
  { name: 'effort', sqlType: 'TEXT' },
  { name: 'permission_mode', sqlType: 'TEXT' },
];

const GENERATION_V5_COLUMNS: ReadonlyArray<{ name: string; sqlType: string }> = [
  { name: 'channel_override_json', sqlType: 'TEXT' },
];

export function migrateCaptainSqliteV2(db: DatabaseSync): void {
  const existingCols = new Set(
    (db.prepare('PRAGMA table_info(captain_inbox)').all() as Array<{ name: string }>).map(
      (col) => col.name,
    ),
  );

  for (const col of [...INBOX_V2_COLUMNS, ...INBOX_V4_COLUMNS, ...INBOX_V6_COLUMNS]) {
    if (!existingCols.has(col.name)) {
      db.exec(`ALTER TABLE captain_inbox ADD COLUMN ${col.name} ${col.sqlType};`);
    }
  }

  const existingCaptainCols = new Set(
    (db.prepare('PRAGMA table_info(captains)').all() as Array<{ name: string }>).map(
      (col) => col.name,
    ),
  );
  for (const col of CAPTAIN_V5_COLUMNS) {
    if (!existingCaptainCols.has(col.name)) {
      db.exec(`ALTER TABLE captains ADD COLUMN ${col.name} ${col.sqlType};`);
    }
  }

  const existingGenCols = new Set(
    (db.prepare('PRAGMA table_info(captain_generations)').all() as Array<{ name: string }>).map(
      (col) => col.name,
    ),
  );
  for (const col of GENERATION_V5_COLUMNS) {
    if (!existingGenCols.has(col.name)) {
      db.exec(`ALTER TABLE captain_generations ADD COLUMN ${col.name} ${col.sqlType};`);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS captain_triage_policies (
      id TEXT PRIMARY KEY,
      owner_subject TEXT NOT NULL,
      captain_id TEXT,
      matter_id TEXT,
      pattern_kind TEXT NOT NULL,
      pattern_value TEXT NOT NULL,
      action TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_captain_triage_policies_owner
      ON captain_triage_policies(owner_subject, captain_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_captain_triage_policies_matter
      ON captain_triage_policies(owner_subject, matter_id);

    CREATE TABLE IF NOT EXISTS captain_digest_archive (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      matter_id TEXT,
      matter_title TEXT,
      session_id TEXT,
      source_turn_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      kind TEXT NOT NULL,
      needs_look INTEGER NOT NULL DEFAULT 0,
      seen INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_captain_digest_turn_dedupe
      ON captain_digest_archive(captain_id, session_id, source_turn_id)
      WHERE session_id IS NOT NULL AND source_turn_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_captain_digest_owner_recent
      ON captain_digest_archive(owner_id, captain_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_captain_inbox_session_state
      ON captain_inbox(session_id, state, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_captain_inbox_reply_request
      ON captain_inbox(captain_id, reply_request_id, session_id)
      WHERE reply_request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_captain_inbox_peer_source
      ON captain_inbox(captain_id, peer_source_session_id, created_at DESC)
      WHERE peer_source_session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_captain_inbox_captain_session_state
      ON captain_inbox(captain_id, session_id, state, created_at DESC)
      WHERE state = 'open';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_captain_inbox_active_dedupe
      ON captain_inbox(captain_id, dedupe_key)
      WHERE dedupe_key IS NOT NULL AND state IN ('open', 'snoozed');
  `);
}

export async function migrateCaptainPostgresV2(
  db: PluginPostgresDatabaseContext,
  tables: CaptainPgTables,
): Promise<void> {
  await db.transaction(async (tx) => {
    const applied = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'captain' AND version = 2`,
    );
    if (applied.rows.length > 0) return;

    for (const col of INBOX_V2_COLUMNS) {
      await tx.query(
        `ALTER TABLE ${tables.inbox} ADD COLUMN IF NOT EXISTS ${col.name} ${col.sqlType}`,
      );
    }

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.triagePolicies} (
      id TEXT PRIMARY KEY,
      owner_subject TEXT NOT NULL,
      captain_id TEXT,
      matter_id TEXT,
      pattern_kind TEXT NOT NULL,
      pattern_value TEXT NOT NULL,
      action TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    )`);
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_triage_policies_owner
       ON ${tables.triagePolicies}(owner_subject, captain_id, created_at DESC)`,
    );
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_triage_policies_matter
       ON ${tables.triagePolicies}(owner_subject, matter_id)`,
    );

    await tx.query(`CREATE TABLE IF NOT EXISTS ${tables.digestArchive} (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      matter_id TEXT,
      matter_title TEXT,
      session_id TEXT,
      source_turn_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      kind TEXT NOT NULL,
      needs_look BOOLEAN NOT NULL DEFAULT FALSE,
      seen BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TEXT NOT NULL
    )`);
    await tx.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_pier_captain_digest_turn_dedupe
       ON ${tables.digestArchive}(captain_id, session_id, source_turn_id)
       WHERE session_id IS NOT NULL AND source_turn_id IS NOT NULL`,
    );
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_digest_owner_recent
       ON ${tables.digestArchive}(owner_id, captain_id, created_at DESC)`,
    );

    await tx.query(
      `INSERT INTO ${tables.migrations} (plugin_id, version, name)
       VALUES ('captain', 2, '002_captain_v2_triage_and_digest')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  });

  await db.transaction(async (tx) => {
    const appliedV3 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'captain' AND version = 3`,
    );
    if (appliedV3.rows.length > 0) return;

    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_inbox_session_state
       ON ${tables.inbox}(session_id, state, created_at DESC)`,
    );
    await tx.query(
      `INSERT INTO ${tables.migrations} (plugin_id, version, name)
       VALUES ('captain', 3, '003_captain_v2_inbox_session_state_idx')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  });

  await db.transaction(async (tx) => {
    const appliedV4 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'captain' AND version = 4`,
    );
    if (appliedV4.rows.length > 0) return;

    for (const col of INBOX_V4_COLUMNS) {
      await tx.query(
        `ALTER TABLE ${tables.inbox} ADD COLUMN IF NOT EXISTS ${col.name} ${col.sqlType}`,
      );
    }

    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_inbox_reply_request
       ON ${tables.inbox}(captain_id, reply_request_id, session_id)
       WHERE reply_request_id IS NOT NULL`,
    );
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_inbox_peer_source
       ON ${tables.inbox}(captain_id, peer_source_session_id, created_at DESC)
       WHERE peer_source_session_id IS NOT NULL`,
    );
    await tx.query(
      `CREATE INDEX IF NOT EXISTS idx_pier_captain_inbox_captain_session_state
       ON ${tables.inbox}(captain_id, session_id, state, created_at DESC)
       WHERE state = 'open'`,
    );

    await tx.query(
      `INSERT INTO ${tables.migrations} (plugin_id, version, name)
       VALUES ('captain', 4, '004_captain_v4_lineage_and_close_reason')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  });

  await db.transaction(async (tx) => {
    const appliedV5 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'captain' AND version = 5`,
    );
    if (appliedV5.rows.length > 0) return;

    for (const col of CAPTAIN_V5_COLUMNS) {
      await tx.query(
        `ALTER TABLE ${tables.captains} ADD COLUMN IF NOT EXISTS ${col.name} ${col.sqlType}`,
      );
    }
    for (const col of GENERATION_V5_COLUMNS) {
      await tx.query(
        `ALTER TABLE ${tables.generations} ADD COLUMN IF NOT EXISTS ${col.name} ${col.sqlType}`,
      );
    }

    await tx.query(
      `INSERT INTO ${tables.migrations} (plugin_id, version, name)
       VALUES ('captain', 5, '005_captain_channel_override_metadata')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  });

  await db.transaction(async (tx) => {
    const appliedV6 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'captain' AND version = 6`,
    );
    if (appliedV6.rows.length > 0) return;

    for (const col of INBOX_V6_COLUMNS) {
      await tx.query(
        `ALTER TABLE ${tables.inbox} ADD COLUMN IF NOT EXISTS ${col.name} ${col.sqlType}`,
      );
    }
    await tx.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_pier_captain_inbox_active_dedupe
       ON ${tables.inbox}(captain_id, dedupe_key)
       WHERE dedupe_key IS NOT NULL AND state IN ('open', 'snoozed')`,
    );

    await tx.query(
      `INSERT INTO ${tables.migrations} (plugin_id, version, name)
       VALUES ('captain', 6, '006_captain_self_inbox_dedupe_and_anchor')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  });
}
