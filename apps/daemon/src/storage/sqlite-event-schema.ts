import type { DatabaseSync } from 'node:sqlite';
import { migrateLegacyEventAutoVacuum } from './sqlite-event-vacuum.ts';

export function initializeEventSchema(db: DatabaseSync) {
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA cache_size=-8000;
      CREATE TABLE IF NOT EXISTS sources (agent TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS observed (id TEXT PRIMARY KEY, cwd TEXT, agent TEXT, summary TEXT,
        state TEXT, wait_signature TEXT, seen INTEGER DEFAULT 0, pending INTEGER DEFAULT 0, fresh INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS capabilities (session TEXT PRIMARY KEY, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS marks (session TEXT, id TEXT, digest TEXT, status TEXT, turn_id TEXT, PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS history_checkpoints (session TEXT PRIMARY KEY, turns TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history_work (session TEXT NOT NULL, turn_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(session,turn_id));
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT, agent TEXT, cwd TEXT, at TEXT, payload TEXT);
      CREATE TABLE IF NOT EXISTS native_queue (key TEXT PRIMARY KEY, session TEXT, at TEXT, payload TEXT);
      CREATE TABLE IF NOT EXISTS event_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_catalog (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS catalog_change_log (
        revision INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        op TEXT NOT NULL CHECK(op IN ('upsert','remove','source.status')),
        session_id TEXT NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        payload TEXT,
        byte_size INTEGER NOT NULL DEFAULT 0,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY(revision, seq)
      );
      CREATE INDEX IF NOT EXISTS catalog_change_log_recorded_at ON catalog_change_log(recorded_at);
      CREATE TABLE IF NOT EXISTS source_health (
        workspace_id TEXT NOT NULL DEFAULT 'local',
        device_id TEXT NOT NULL DEFAULT 'local',
        source_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('healthy','degraded','warning')),
        category TEXT NOT NULL DEFAULT 'healthy',
        severity TEXT NOT NULL DEFAULT 'info',
        published_code TEXT NOT NULL DEFAULT '',
        published_message TEXT NOT NULL DEFAULT '',
        last_error_code TEXT,
        last_error_message TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        consecutive_successes INTEGER NOT NULL DEFAULT 0,
        last_scan_seq INTEGER NOT NULL DEFAULT 0,
        state_version INTEGER NOT NULL DEFAULT 1,
        first_failed_at TEXT,
        last_failed_at TEXT,
        last_succeeded_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(workspace_id, device_id, source_key)
      );
      CREATE TABLE IF NOT EXISTS remote_cursors (device TEXT NOT NULL, epoch TEXT NOT NULL, cursor INTEGER NOT NULL, PRIMARY KEY(device,epoch));
      CREATE TABLE IF NOT EXISTS live_messages (session TEXT NOT NULL, request TEXT NOT NULL, message TEXT NOT NULL, source TEXT, text TEXT NOT NULL, at TEXT NOT NULL, interrupted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session,request,message));
      CREATE TABLE IF NOT EXISTS stream_ends (session TEXT NOT NULL, request TEXT NOT NULL, slot TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('failed','completed','interrupted')), PRIMARY KEY(session,request,slot));
      CREATE TABLE IF NOT EXISTS live_items (session TEXT NOT NULL, turn TEXT NOT NULL, item TEXT NOT NULL, observer TEXT NOT NULL,
        from_start INTEGER NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, phase TEXT, PRIMARY KEY(session,turn,item));
      CREATE TABLE IF NOT EXISTS live_versions (session TEXT PRIMARY KEY, sequence INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS native_lifecycle_unique ON events(session,json_extract(payload,'$.type'),json_extract(payload,'$.turnId'),ifnull(json_extract(payload,'$.itemId'),''))
        WHERE json_extract(payload,'$.source')='native' AND json_extract(payload,'$.type') IN
        ('turn.started','turn.completed','turn.failed','turn.interrupted','item.started','item.completed');
      DROP INDEX IF EXISTS native_transitions;
      CREATE INDEX IF NOT EXISTS session_events ON events(session,id);`);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('live_items') WHERE name='input_id'").get())
      db.exec('ALTER TABLE live_items ADD COLUMN input_id TEXT');
    if (!db.prepare("SELECT 1 FROM pragma_table_info('marks') WHERE name='turn_id'").get())
      db.exec('ALTER TABLE marks ADD COLUMN turn_id TEXT');
    if (
      !db.prepare("SELECT 1 FROM pragma_table_info('observed') WHERE name='wait_signature'").get()
    )
      db.exec('ALTER TABLE observed ADD COLUMN wait_signature TEXT');
    if (!db.prepare("SELECT 1 FROM pragma_table_info('observed') WHERE name='marks_resync'").get())
      db.exec('ALTER TABLE observed ADD COLUMN marks_resync INTEGER NOT NULL DEFAULT 0');
    if (
      !db.prepare("SELECT 1 FROM pragma_table_info('observed') WHERE name='pending_reason'").get()
    )
      db.exec('ALTER TABLE observed ADD COLUMN pending_reason TEXT');
    if (
      !db
        .prepare("SELECT 1 FROM pragma_table_info('observed') WHERE name='pending_generation'")
        .get()
    )
      db.exec('ALTER TABLE observed ADD COLUMN pending_generation INTEGER NOT NULL DEFAULT 0');
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('observed') WHERE name='pending_content_revision'",
        )
        .get()
    )
      db.exec('ALTER TABLE observed ADD COLUMN pending_content_revision TEXT');
    if (
      !db
        .prepare("SELECT 1 FROM pragma_table_info('observed') WHERE name='pending_updated_at'")
        .get()
    )
      db.exec('ALTER TABLE observed ADD COLUMN pending_updated_at INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS marks_session_turn ON marks(session,turn_id)');
    db.exec('CREATE INDEX IF NOT EXISTS marks_session_turn_id ON marks(session,turn_id,id)');
    db.exec(
      'CREATE INDEX IF NOT EXISTS observed_pending_tier_idx ON observed(pending, pending_reason, agent, id) WHERE pending=1',
    );
    migrateSqliteCatalogChangeLogConstraint(db);
    initializeSqliteCatalogLogFloor(db);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  migrateLegacyEventAutoVacuum(db);
}

function migrateSqliteCatalogChangeLogConstraint(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='catalog_change_log'")
    .get() as { sql?: string } | undefined;
  if (!row?.sql || row.sql.includes("'source.status'")) return;
  db.exec(`
    CREATE TABLE catalog_change_log_v2 (
      revision INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      op TEXT NOT NULL CHECK(op IN ('upsert','remove','source.status')),
      session_id TEXT NOT NULL,
      cwd TEXT NOT NULL DEFAULT '',
      payload TEXT,
      byte_size INTEGER NOT NULL DEFAULT 0,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY(revision, seq)
    );
    INSERT INTO catalog_change_log_v2 (revision, seq, op, session_id, cwd, payload, byte_size, recorded_at)
    SELECT revision, seq, op, session_id, cwd, payload, byte_size, recorded_at FROM catalog_change_log;
    DROP TABLE catalog_change_log;
    ALTER TABLE catalog_change_log_v2 RENAME TO catalog_change_log;
    CREATE INDEX IF NOT EXISTS catalog_change_log_recorded_at ON catalog_change_log(recorded_at);
  `);
}

/**
 * Initialize `catalog_log_floor` once when migrating a pre-v22 database (or booting a fresh DB).
 *
 * If `directory_revision > 0` already exists without a persisted floor, preserve only a proven
 * contiguous tail ending at `directory_revision`; otherwise set the floor to `directory_revision`
 * so clients holding older cursors are forced onto a full snapshot instead of skipping revisions.
 */
function initializeSqliteCatalogLogFloor(db: DatabaseSync): void {
  const existingFloor = db
    .prepare("SELECT value FROM event_settings WHERE key='catalog_log_floor'")
    .get() as { value?: string } | undefined;
  if (existingFloor !== undefined) return;

  const dirRow = db
    .prepare("SELECT value FROM event_settings WHERE key='directory_revision'")
    .get() as { value?: string } | undefined;
  const dirRev = Math.max(0, Math.trunc(Number(dirRow?.value ?? 0)));
  let initialFloor = 0;
  if (dirRev > 0) {
    const stats = db
      .prepare(
        `SELECT MIN(revision) AS min_rev,
                MAX(revision) AS max_rev,
                COUNT(DISTINCT revision) AS rev_cnt
           FROM catalog_change_log
          WHERE revision > 0 AND revision <= ?`,
      )
      .get(dirRev) as
      | { min_rev?: number | null; max_rev?: number | null; rev_cnt?: number | null }
      | undefined;
    const minRev = Number(stats?.min_rev ?? 0);
    const maxRev = Number(stats?.max_rev ?? 0);
    const revCnt = Number(stats?.rev_cnt ?? 0);
    if (revCnt > 0 && maxRev === dirRev && revCnt === maxRev - minRev + 1) {
      initialFloor = Math.max(0, minRev - 1);
    } else {
      initialFloor = dirRev;
    }
  }
  db.prepare("INSERT OR IGNORE INTO event_settings(key, value) VALUES('catalog_log_floor', ?)").run(
    String(initialFloor),
  );
}
