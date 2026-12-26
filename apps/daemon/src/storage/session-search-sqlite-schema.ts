import type { DatabaseSync } from 'node:sqlite';
import { computeSearchContentFingerprint, parseSearchTimestampMs } from './session-search-text.ts';

export const SEARCH_SCHEMA_VERSION = '3';
export const SEARCH_SCHEMA_PENDING_VACUUM = '3-pending-vacuum';

function setSchemaVersion(db: DatabaseSync, version: string): void {
  db.prepare(
    `INSERT INTO search_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(version);
}

function getTableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  return new Set(rows.map((r) => String(r.name ?? '')));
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
      coverage TEXT NOT NULL DEFAULT 'full' CHECK(coverage IN ('full', 'tail')),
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
    CREATE INDEX IF NOT EXISTS search_messages_global_recent_idx
      ON search_messages(created_at_ms DESC, message_seq DESC, message_id DESC);
  `);
}

function ensureV3Columns(db: DatabaseSync): void {
  const sessionCols = getTableColumns(db, 'indexed_sessions');
  if (!sessionCols.has('session_updated_at_ms')) {
    db.exec(
      'ALTER TABLE indexed_sessions ADD COLUMN session_updated_at_ms INTEGER NOT NULL DEFAULT 0',
    );
  }
  if (!sessionCols.has('content_fingerprint')) {
    db.exec("ALTER TABLE indexed_sessions ADD COLUMN content_fingerprint TEXT NOT NULL DEFAULT ''");
  }
  if (!sessionCols.has('index_version')) {
    db.exec('ALTER TABLE indexed_sessions ADD COLUMN index_version INTEGER NOT NULL DEFAULT 0');
  }
  if (!sessionCols.has('coverage')) {
    db.exec("ALTER TABLE indexed_sessions ADD COLUMN coverage TEXT NOT NULL DEFAULT 'full'");
  }

  const messageCols = getTableColumns(db, 'search_messages');
  if (!messageCols.has('created_at_ms')) {
    db.exec('ALTER TABLE search_messages ADD COLUMN created_at_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!messageCols.has('message_seq')) {
    db.exec('ALTER TABLE search_messages ADD COLUMN message_seq INTEGER NOT NULL DEFAULT 0');
  }
}

/**
 * In-place, lossless v2 / v2-pending-vacuum -> v3 upgrade inside an active transaction.
 * Preserves every existing `search_messages` row and FTS5 posting list without dropping tables.
 */
function migrateV2ToV3InTx(db: DatabaseSync): void {
  ensureV3Columns(db);

  // Backfill `created_at_ms` and deterministic `message_seq` per session without touching `content`
  // so `search_messages_au` (AFTER UPDATE OF content) never rewrites FTS5.
  const allMessages = db
    .prepare(
      `SELECT rowid, session_id, message_id, role, created_at, content
       FROM search_messages
       ORDER BY session_id ASC, rowid ASC`,
    )
    .all() as Array<{
    rowid: number;
    session_id: string;
    message_id: string;
    role: 'user' | 'assistant';
    created_at: string;
    content: string;
  }>;

  const bySession = new Map<string, typeof allMessages>();
  for (const row of allMessages) {
    let bucket = bySession.get(row.session_id);
    if (!bucket) {
      bucket = [];
      bySession.set(row.session_id, bucket);
    }
    bucket.push(row);
  }

  const updateMsgStmt = db.prepare(
    'UPDATE search_messages SET created_at_ms = ?, message_seq = ? WHERE rowid = ?',
  );
  const sessionStats = new Map<
    string,
    { maxCreatedAtMs: number; fingerprint: string; count: number }
  >();

  for (const [sessionId, rows] of bySession) {
    const ordered = rows
      .map((row) => ({
        row,
        createdAtMs: parseSearchTimestampMs(row.created_at),
      }))
      .sort(
        (a, b) =>
          a.createdAtMs - b.createdAtMs ||
          Number(a.row.rowid) - Number(b.row.rowid) ||
          (a.row.message_id < b.row.message_id ? -1 : a.row.message_id > b.row.message_id ? 1 : 0),
      );

    let maxCreatedAtMs = 0;
    for (let seq = 0; seq < ordered.length; seq += 1) {
      const item = ordered[seq]!;
      if (item.createdAtMs > maxCreatedAtMs) maxCreatedAtMs = item.createdAtMs;
      updateMsgStmt.run(item.createdAtMs, seq, item.row.rowid);
    }

    const fingerprint = computeSearchContentFingerprint(
      ordered.map((item) => ({
        messageId: item.row.message_id,
        role: item.row.role,
        createdAt: item.row.created_at,
        content: item.row.content,
      })),
    );
    sessionStats.set(sessionId, { maxCreatedAtMs, fingerprint, count: ordered.length });
  }

  const sessions = db
    .prepare(
      'SELECT session_id, session_updated_at, message_count, index_version FROM indexed_sessions',
    )
    .all() as Array<{
    session_id: string;
    session_updated_at: string;
    message_count: number;
    index_version: number;
  }>;
  const updateSessionStmt = db.prepare(
    `UPDATE indexed_sessions
     SET session_updated_at_ms = ?,
         message_count = ?,
         content_fingerprint = ?,
         index_version = ?,
         coverage = ?
     WHERE session_id = ?`,
  );
  for (const s of sessions) {
    const stats = sessionStats.get(s.session_id);
    const updatedAtMs =
      parseSearchTimestampMs(s.session_updated_at) || (stats?.maxCreatedAtMs ?? 0);
    const coverage = s.session_updated_at === '' ? 'tail' : 'full';
    const nextVersion = Math.max(1, Number(s.index_version ?? 0));
    const count = stats ? stats.count : Number(s.message_count ?? 0);
    updateSessionStmt.run(
      updatedAtMs,
      count,
      stats?.fingerprint ?? '',
      nextVersion,
      coverage,
      s.session_id,
    );
  }

  db.exec(`
    DROP INDEX IF EXISTS search_messages_session_only_idx;
    DROP INDEX IF EXISTS search_messages_recent_idx;
  `);
  createSchemaObjects(db);
}

function completePendingVacuum(db: DatabaseSync): void {
  // Outside transaction: switch auto_vacuum to INCREMENTAL, compact legacy pages,
  // truncate WAL, and release scratch memory before finalizing schema_version = '3'.
  db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  db.exec('VACUUM;');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('PRAGMA shrink_memory;');
  setSchemaVersion(db, SEARCH_SCHEMA_VERSION);
}

/**
 * Initialize SQLite PRAGMAs, v3 schema objects, lossless v2 -> v3 in-place upgrade,
 * and idempotent two-phase v1 -> v3 compaction.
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
    ensureV3Columns(db);
    createSchemaObjects(db);
    return;
  }

  if (currentVersion === SEARCH_SCHEMA_PENDING_VACUUM) {
    // Phase 1 already built the v3 tables; resume Phase 2 compaction without dropping data.
    ensureV3Columns(db);
    createSchemaObjects(db);
    completePendingVacuum(db);
    return;
  }

  // Lossless in-place migration for existing v2 / v2-pending-vacuum databases: NEVER drop tables!
  const isV2 =
    (currentVersion === '2' || currentVersion === '2-pending-vacuum') &&
    existingTables.has('indexed_sessions') &&
    existingTables.has('search_messages') &&
    existingTables.has('search_messages_fts');

  if (isV2) {
    const needsVacuum = currentVersion === '2-pending-vacuum';
    db.exec('BEGIN IMMEDIATE');
    try {
      migrateV2ToV3InTx(db);
      setSchemaVersion(db, needsVacuum ? SEARCH_SCHEMA_PENDING_VACUUM : SEARCH_SCHEMA_VERSION);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw error;
    }
    if (needsVacuum) {
      completePendingVacuum(db);
    }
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
