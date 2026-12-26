import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  escapeFts5Phrase,
  escapeSqlLike,
  parseSearchTerms,
  type SearchableMessageRow,
} from './session-search-text.ts';
import {
  SESSION_SEARCH_MAX_LIMIT,
  type SessionSearchCheckpointMode,
  type SessionSearchHit,
  type SessionSearchQueryOptions,
  type SessionSearchQueryResult,
  type SessionSearchStorage,
} from './session-search-types.ts';

interface SearchMessageDbRow {
  session_id: string;
  message_id: string;
  role: 'user' | 'assistant';
  created_at: string;
  content: string;
}

interface ExistingSearchMessageRow {
  rowid: number;
  message_id: string;
  role: 'user' | 'assistant';
  created_at: string;
  session_updated_at_ms: number;
  content: string;
}

const SEARCH_SCHEMA_VERSION = '2';
const SMALL_VISIBLE_SESSION_LIMIT = 200;
const SHORT_TERM_RECENT_WINDOW = 4_000;

function parseSessionUpdatedAtMs(updatedAt: string): number {
  if (!updatedAt) return 0;
  const parsed = Date.parse(updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildVisibleFilter(
  visibleSessionIds: ReadonlySet<string>,
  column: string,
): { clause: string; params: SQLInputValue[] } {
  if (visibleSessionIds.size <= SMALL_VISIBLE_SESSION_LIMIT) {
    const ids = [...visibleSessionIds];
    return {
      clause: `${column} IN (${ids.map(() => '?').join(', ')})`,
      params: ids,
    };
  }
  return {
    clause: `${column} IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify([...visibleSessionIds])],
  };
}

export class SqliteSessionSearchIndex implements SessionSearchStorage {
  private readonly db: DatabaseSync;
  private readonly indexedSessions = new Map<string, string>();
  private closed = false;
  private revisionCounter = 0;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(stateDir, 'search.sqlite'));
    this.initSchema();
    this.hydrateIndexedSessions();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -4000;
      PRAGMA busy_timeout = 2000;
      PRAGMA auto_vacuum = INCREMENTAL;
    `);

    const existingTables = new Set(
      (
        this.db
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
      const row = this.db
        .prepare("SELECT value FROM search_meta WHERE key = 'schema_version'")
        .get() as { value?: string } | undefined;
      currentVersion = row?.value;
    }

    const needsRebuild = currentVersion !== SEARCH_SCHEMA_VERSION;
    const hadLegacyTables =
      existingTables.has('indexed_sessions') ||
      existingTables.has('search_messages') ||
      existingTables.has('search_messages_fts');

    if (needsRebuild) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (hadLegacyTables) {
          this.db.exec(`
            DROP TRIGGER IF EXISTS search_messages_ai;
            DROP TRIGGER IF EXISTS search_messages_ad;
            DROP TRIGGER IF EXISTS search_messages_au;
            DROP TABLE IF EXISTS search_messages_fts;
            DROP TABLE IF EXISTS search_messages;
            DROP TABLE IF EXISTS indexed_sessions;
          `);
        }
        this.createSchemaObjects();
        this.db
          .prepare(
            `INSERT INTO search_meta (key, value) VALUES ('schema_version', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run(SEARCH_SCHEMA_VERSION);
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* ignore rollback failure */
        }
        throw error;
      }
      if (hadLegacyTables) {
        this.db.exec('VACUUM;');
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        this.db.exec('PRAGMA shrink_memory;');
      }
      return;
    }

    this.createSchemaObjects();
  }

  private createSchemaObjects(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS indexed_sessions (
        session_id TEXT PRIMARY KEY,
        session_updated_at TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        indexed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS search_messages (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        created_at TEXT NOT NULL,
        session_updated_at_ms INTEGER NOT NULL DEFAULT 0,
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

      CREATE INDEX IF NOT EXISTS search_messages_session_only_idx
        ON search_messages(session_id);
      CREATE INDEX IF NOT EXISTS search_messages_recent_idx
        ON search_messages(session_updated_at_ms DESC, rowid DESC);
    `);
  }

  private hydrateIndexedSessions(): void {
    const rows = this.db
      .prepare('SELECT session_id, session_updated_at FROM indexed_sessions')
      .all() as Array<{ session_id: string; session_updated_at: string }>;
    for (const row of rows) {
      this.indexedSessions.set(row.session_id, row.session_updated_at);
    }
  }

  private assertOpen(): boolean {
    return !this.closed && this.db.isOpen;
  }

  async getIndexedUpdatedAt(sessionId: string): Promise<string | undefined> {
    if (!this.assertOpen()) return undefined;
    return this.indexedSessions.get(sessionId);
  }

  async getAllIndexedUpdatedAt(): Promise<Map<string, string>> {
    if (!this.assertOpen()) return new Map();
    return new Map(this.indexedSessions);
  }

  async countIndexedSessions(visibleSessionIds: ReadonlySet<string>): Promise<number> {
    if (!this.assertOpen() || visibleSessionIds.size === 0 || this.indexedSessions.size === 0) {
      return 0;
    }
    let count = 0;
    if (this.indexedSessions.size <= visibleSessionIds.size) {
      for (const sessionId of this.indexedSessions.keys()) {
        if (visibleSessionIds.has(sessionId)) count += 1;
      }
    } else {
      for (const sessionId of visibleSessionIds) {
        if (this.indexedSessions.has(sessionId)) count += 1;
      }
    }
    return count;
  }

  async upsertSession(
    sessionId: string,
    sessionUpdatedAt: string,
    messages: readonly SearchableMessageRow[],
  ): Promise<boolean> {
    if (!this.assertOpen()) return false;
    const deduped = new Map<string, SearchableMessageRow>();
    for (const msg of messages) {
      if (deduped.has(msg.messageId)) deduped.delete(msg.messageId);
      deduped.set(msg.messageId, msg);
    }
    const nextMessages = [...deduped.values()];

    const existing = this.db
      .prepare(
        'SELECT session_updated_at, message_count FROM indexed_sessions WHERE session_id = ?',
      )
      .get(sessionId) as { session_updated_at?: string; message_count?: number } | undefined;
    if (
      existing &&
      existing.session_updated_at === sessionUpdatedAt &&
      Number(existing.message_count) === nextMessages.length
    ) {
      this.indexedSessions.set(sessionId, sessionUpdatedAt);
      return false;
    }

    const now = new Date().toISOString();
    const sessionUpdatedAtMs = parseSessionUpdatedAtMs(sessionUpdatedAt);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRows = this.db
        .prepare(
          `SELECT rowid, message_id, role, created_at, session_updated_at_ms, content
           FROM search_messages
           WHERE session_id = ?`,
        )
        .all(sessionId) as unknown as ExistingSearchMessageRow[];

      const existingById = new Map<string, ExistingSearchMessageRow>();
      for (const row of existingRows) {
        existingById.set(row.message_id, row);
      }

      const deleteByRowId = this.db.prepare('DELETE FROM search_messages WHERE rowid = ?');
      for (const [messageId, prev] of existingById) {
        if (!deduped.has(messageId)) {
          deleteByRowId.run(prev.rowid);
        }
      }

      if (nextMessages.length > 0) {
        const insertStmt = this.db.prepare(
          `INSERT INTO search_messages
             (session_id, message_id, role, created_at, session_updated_at_ms, content)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const updateContentStmt = this.db.prepare(
          `UPDATE search_messages
           SET role = ?, created_at = ?, session_updated_at_ms = ?, content = ?
           WHERE rowid = ?`,
        );
        const updateMetaStmt = this.db.prepare(
          `UPDATE search_messages
           SET role = ?, created_at = ?, session_updated_at_ms = ?
           WHERE rowid = ?`,
        );
        for (const msg of nextMessages) {
          const rowUpdatedAtMs = sessionUpdatedAtMs || parseSessionUpdatedAtMs(msg.createdAt);
          const prev = existingById.get(msg.messageId);
          if (!prev) {
            insertStmt.run(
              sessionId,
              msg.messageId,
              msg.role,
              msg.createdAt,
              rowUpdatedAtMs,
              msg.content,
            );
          } else if (prev.content !== msg.content) {
            updateContentStmt.run(msg.role, msg.createdAt, rowUpdatedAtMs, msg.content, prev.rowid);
          } else if (
            prev.role !== msg.role ||
            prev.created_at !== msg.createdAt ||
            Number(prev.session_updated_at_ms) !== rowUpdatedAtMs
          ) {
            updateMetaStmt.run(msg.role, msg.createdAt, rowUpdatedAtMs, prev.rowid);
          }
        }
      }

      this.db
        .prepare(
          `INSERT INTO indexed_sessions (session_id, session_updated_at, message_count, indexed_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             session_updated_at = excluded.session_updated_at,
             message_count = excluded.message_count,
             indexed_at = excluded.indexed_at`,
        )
        .run(sessionId, sessionUpdatedAt, nextMessages.length, now);
      this.db.exec('COMMIT');
      this.indexedSessions.set(sessionId, sessionUpdatedAt);
      this.revisionCounter += 1;
      return true;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw error;
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (!this.assertOpen()) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const deletedMessages = this.db
        .prepare('DELETE FROM search_messages WHERE session_id = ?')
        .run(sessionId);
      const deletedSession = this.db
        .prepare('DELETE FROM indexed_sessions WHERE session_id = ?')
        .run(sessionId);
      this.db.exec('COMMIT');
      this.indexedSessions.delete(sessionId);
      if (Number(deletedMessages.changes) > 0 || Number(deletedSession.changes) > 0) {
        this.revisionCounter += 1;
      }
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw error;
    }
  }

  async getRevision(): Promise<string> {
    if (!this.assertOpen()) return 'closed';
    return `sqlite:${this.revisionCounter}:${this.indexedSessions.size}`;
  }

  private searchWithFts(
    trigramTerms: readonly string[],
    shortTerms: readonly string[],
    lowerTerms: readonly string[],
    visibleSessionIds: ReadonlySet<string>,
    limit: number,
  ): SessionSearchHit[] {
    const ftsQuery = trigramTerms.map(escapeFts5Phrase).join(' AND ');
    const visible = buildVisibleFilter(visibleSessionIds, 'm.session_id');
    const whereClauses: string[] = ['search_messages_fts MATCH ?', visible.clause];
    const params: SQLInputValue[] = [ftsQuery, ...visible.params];

    for (const shortTerm of shortTerms) {
      whereClauses.push("LOWER(m.content) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLike(shortTerm.toLowerCase())}%`);
    }
    params.push(limit);

    // Deduplicate by session_id inside SQL before LIMIT so a single chatty session
    // or another tenant's newer traffic can never starve other visible sessions.
    const stmt = this.db.prepare(`
      WITH per_session AS (
        SELECT
          m.session_id,
          MAX(m.session_updated_at_ms) AS max_updated_ms,
          MAX(m.rowid) AS latest_rowid
        FROM search_messages_fts
        JOIN search_messages m ON m.rowid = search_messages_fts.rowid
        WHERE ${whereClauses.join(' AND ')}
        GROUP BY m.session_id
        ORDER BY max_updated_ms DESC, latest_rowid DESC
        LIMIT ?
      )
      SELECT m.session_id, m.message_id, m.role, m.created_at, m.content
      FROM per_session p
      JOIN search_messages m ON m.rowid = p.latest_rowid
      ORDER BY p.max_updated_ms DESC, p.latest_rowid DESC
    `);

    const rows = stmt.all(...params) as unknown as SearchMessageDbRow[];
    const hits: SessionSearchHit[] = [];
    for (const row of rows) {
      if (!visibleSessionIds.has(row.session_id)) continue;
      const lowerContent = row.content.toLowerCase();
      if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
      hits.push({
        sessionId: row.session_id,
        messageId: row.message_id,
        role: row.role,
        createdAt: row.created_at,
        content: row.content,
      });
    }
    return hits;
  }

  private searchShortTermsBounded(
    lowerTerms: readonly string[],
    visibleSessionIds: ReadonlySet<string>,
    limit: number,
  ): SessionSearchHit[] {
    const hits: SessionSearchHit[] = [];
    const seenSessions = new Set<string>();

    // Small visibility sets (<= 200 sessions, e.g. multi-tenant user) push session_id IN (...)
    // directly into idx_search_messages_session so other tenants' rows are never scanned.
    if (visibleSessionIds.size <= SMALL_VISIBLE_SESSION_LIMIT) {
      const visible = buildVisibleFilter(visibleSessionIds, 'session_id');
      const stmt = this.db.prepare(`
        SELECT session_id, message_id, role, created_at, content
        FROM search_messages
        WHERE ${visible.clause}
        ORDER BY session_updated_at_ms DESC, rowid DESC
        LIMIT ?
      `);
      const iterable = stmt.iterate(
        ...visible.params,
        SHORT_TERM_RECENT_WINDOW,
      ) as unknown as Iterable<SearchMessageDbRow>;
      for (const row of iterable) {
        if (seenSessions.has(row.session_id)) continue;
        const lowerContent = row.content.toLowerCase();
        if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
        seenSessions.add(row.session_id);
        hits.push({
          sessionId: row.session_id,
          messageId: row.message_id,
          role: row.role,
          createdAt: row.created_at,
          content: row.content,
        });
        if (hits.length >= limit) break;
      }
      return hits;
    }

    // Large visibility sets (> 200 sessions, e.g. admin workspace): stream directly along
    // idx_search_messages_recency with zero temp B-tree sort, stopping immediately once `limit`
    // distinct visible sessions match or `SHORT_TERM_RECENT_WINDOW` visible rows are checked.
    const stmt = this.db.prepare(`
      SELECT session_id, message_id, role, created_at, content
      FROM search_messages
      ORDER BY session_updated_at_ms DESC, rowid DESC
    `);
    const iterable = stmt.iterate() as unknown as Iterable<SearchMessageDbRow>;
    const maxTotalScanned = SHORT_TERM_RECENT_WINDOW * 10;
    let visibleScanned = 0;
    let totalScanned = 0;
    for (const row of iterable) {
      totalScanned += 1;
      if (totalScanned > maxTotalScanned) break;
      if (!visibleSessionIds.has(row.session_id)) continue;
      visibleScanned += 1;
      if (visibleScanned > SHORT_TERM_RECENT_WINDOW) break;
      if (seenSessions.has(row.session_id)) continue;
      const lowerContent = row.content.toLowerCase();
      if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
      seenSessions.add(row.session_id);
      hits.push({
        sessionId: row.session_id,
        messageId: row.message_id,
        role: row.role,
        createdAt: row.created_at,
        content: row.content,
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  async search(options: SessionSearchQueryOptions): Promise<SessionSearchQueryResult> {
    const revision = await this.getRevision();
    const limit = Math.min(SESSION_SEARCH_MAX_LIMIT, Math.max(0, Math.trunc(options.limit)));
    if (!this.assertOpen() || options.visibleSessionIds.size === 0 || limit <= 0) {
      return { hits: [], revision };
    }
    const { terms, trigramTerms, shortTerms } = parseSearchTerms(options.query);
    if (terms.length === 0) {
      return { hits: [], revision };
    }
    const lowerTerms = terms.map((term) => term.toLowerCase());
    const hits =
      trigramTerms.length > 0
        ? this.searchWithFts(trigramTerms, shortTerms, lowerTerms, options.visibleSessionIds, limit)
        : this.searchShortTermsBounded(lowerTerms, options.visibleSessionIds, limit);
    return { hits, revision };
  }

  async optimize(): Promise<void> {
    if (!this.assertOpen()) return;
    this.db.exec("INSERT INTO search_messages_fts(search_messages_fts) VALUES ('optimize');");
  }

  async checkpoint(mode: SessionSearchCheckpointMode = 'passive'): Promise<void> {
    if (!this.assertOpen()) return;
    if (mode === 'truncate') {
      this.db.exec("INSERT INTO search_messages_fts(search_messages_fts) VALUES ('optimize');");
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      this.db.exec('PRAGMA incremental_vacuum(200);');
      this.db.exec('PRAGMA shrink_memory;');
      return;
    }
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    this.db.exec('PRAGMA shrink_memory;');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.indexedSessions.clear();
    try {
      if (this.db.isOpen) {
        this.db.close();
      }
    } catch {
      /* Ignore already-closed handle */
    }
  }
}
