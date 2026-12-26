import type { DatabaseSync } from 'node:sqlite';

export const SEARCH_SCHEMA_VERSION = '3';
export const SEARCH_SCHEMA_PENDING_VACUUM = '3-pending-vacuum';

function setSchemaVersion(db: DatabaseSync, version: string): void {
  db.prepare(
    `INSERT INTO search_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(version);
}

function createSchemaObjects(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS indexed_sessions (
      session_id TEXT PRIMARY KEY,
      session_updated_at TEXT NOT NULL,
      session_updated_at_ms INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL,
      content_fingerprint TEXT NOT NULL DEFAULT '',
      index_version INTEGER NOT NULL DEFAULT 0,
      indexed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS search_messages (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      created_at TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      message_seq INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL,
      UNIQUE(session_id, message_id)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS search_messages_fts USING fts5(
      content,
      content='search_messages',
      content_rowid='rowid',
      tokenize='trigram'
    );

    CREATE TRIGGER IF NOT EXISTS search_messages_ai AFTER INSERT ON search_messages BEGIN
      INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
    END;

    CREATE TRIGGER IF NOT EXISTS search_messages_ad AFTER DELETE ON search_messages BEGIN
      INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
    END;

    CREATE TRIGGER IF NOT EXISTS search_messages_au
    AFTER UPDATE OF content ON search_messages
    WHEN old.content != new.content
    BEGIN
      INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
      INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
    END;

    CREATE INDEX IF NOT EXISTS indexed_sessions_updated_idx
      ON indexed_sessions(session_updated_at_ms DESC, session_id DESC);
    CREATE INDEX IF NOT EXISTS search_messages_session_order_idx
      ON search_messages(session_id, created_at_ms DESC, message_seq DESC, message_id DESC);
  `);
}

function completePendingVacuum(db: DatabaseSync): void {
  // Outside transaction: switch auto_vacuum to INCREMENTAL, compact legacy pages,
  // truncate WAL, and release scratch memory before finalizing schema_version = '2'.
  db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  db.exec('VACUUM;');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('PRAGMA shrink_memory;');
  setSchemaVersion(db, SEARCH_SCHEMA_VERSION);
}

/**
 * Initialize SQLite PRAGMAs, v2 schema objects, and idempotent two-phase v1 -> v2 compaction.
 *
 * PRAGMA order is critical on brand-new databases: `busy_timeout` and `auto_vacuum = INCREMENTAL`
 * must run BEFORE `journal_mode = WAL` creates page 1, otherwise SQLite locks `auto_vacuum` at 0.
 */
export function initializeSessionSearchSqliteSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA busy_timeout = 2000;
    PRAGMA auto_vacuum = INCREMENTAL;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -4000;
    PRAGMA temp_store = MEMORY;
  `);

  const existingTables = new Set(
    (
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name IN ('search_meta', 'indexed_sessions', 'search_messages', 'search_messages_fts')`,
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name),
  );

  let currentVersion: string | undefined;
  if (existingTables.has('search_meta')) {
    const row = db.prepare("SELECT value FROM search_meta WHERE key = 'schema_version'").get() as
      | { value?: string }
      | undefined;
    currentVersion = row?.value;
  }

  if (currentVersion === SEARCH_SCHEMA_VERSION) {
    createSchemaObjects(db);
    return;
  }

  if (currentVersion === SEARCH_SCHEMA_PENDING_VACUUM) {
    // Phase 1 already rebuilt the v2 tables; resume Phase 2 compaction without dropping data.
    createSchemaObjects(db);
    completePendingVacuum(db);
    return;
  }

  const hadLegacyTables =
    existingTables.has('indexed_sessions') ||
    existingTables.has('search_messages') ||
    existingTables.has('search_messages_fts');

  db.exec('BEGIN IMMEDIATE');
  try {
    if (hadLegacyTables) {
      db.exec(`
        DROP TRIGGER IF EXISTS search_messages_ai;
        DROP TRIGGER IF EXISTS search_messages_ad;
        DROP TRIGGER IF EXISTS search_messages_au;
        DROP TABLE IF EXISTS search_messages_fts;
        DROP TABLE IF EXISTS search_messages;
        DROP TABLE IF EXISTS indexed_sessions;
      `);
    }
    createSchemaObjects(db);
    setSchemaVersion(db, hadLegacyTables ? SEARCH_SCHEMA_PENDING_VACUUM : SEARCH_SCHEMA_VERSION);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore rollback failure */
    }
    throw error;
  }

  if (hadLegacyTables) {
    completePendingVacuum(db);
  }
}
