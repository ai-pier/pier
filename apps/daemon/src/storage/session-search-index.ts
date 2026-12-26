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

const SMALL_VISIBLE_SESSION_LIMIT = 200;
const FTS_PAGE_SIZE = 120;
const FTS_MAX_PAGES = 3;
const SHORT_TERM_RECENT_WINDOW = 4_000;

function parseSessionUpdatedAtMs(updatedAt: string): number {
  if (!updatedAt) return 0;
  const parsed = Date.parse(updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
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
      PRAGMA cache_size = -16000;
      PRAGMA busy_timeout = 2000;
      PRAGMA auto_vacuum = INCREMENTAL;
    `);
    try {
      this.db.exec('PRAGMA mmap_size = 67108864;');
    } catch {
      /* mmap_size is best-effort on filesystems or builds that disallow it. */
    }
    this.db.exec(`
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

      CREATE TRIGGER IF NOT EXISTS search_messages_au AFTER UPDATE ON search_messages BEGIN
        INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
          VALUES ('delete', old.rowid, old.content);
        INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
    `);

    const hasUpdatedMs = Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM pragma_table_info('search_messages') WHERE name = 'session_updated_at_ms'",
        )
        .get(),
    );
    if (!hasUpdatedMs) {
      this.db.exec(
        'ALTER TABLE search_messages ADD COLUMN session_updated_at_ms INTEGER NOT NULL DEFAULT 0;',
      );
    }
    this.db.exec(`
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
    const existing = this.db
      .prepare(
        'SELECT session_updated_at, message_count FROM indexed_sessions WHERE session_id = ?',
      )
      .get(sessionId) as { session_updated_at?: string; message_count?: number } | undefined;
    if (
      existing &&
      existing.session_updated_at === sessionUpdatedAt &&
      Number(existing.message_count) === messages.length
    ) {
      this.indexedSessions.set(sessionId, sessionUpdatedAt);
      return false;
    }

    const now = new Date().toISOString();
    const sessionUpdatedAtMs = parseSessionUpdatedAtMs(sessionUpdatedAt);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM search_messages WHERE session_id = ?').run(sessionId);
      if (messages.length > 0) {
        const insert = this.db.prepare(
          `INSERT INTO search_messages
             (session_id, message_id, role, created_at, session_updated_at_ms, content)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const msg of messages) {
          const msgTs = parseSessionUpdatedAtMs(msg.createdAt) || sessionUpdatedAtMs;
          insert.run(sessionId, msg.messageId, msg.role, msg.createdAt, msgTs, msg.content);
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
        .run(sessionId, sessionUpdatedAt, messages.length, now);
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

  private collectHits(
    rows: Iterable<SearchMessageDbRow>,
    visibleSessionIds: ReadonlySet<string>,
    lowerTerms: readonly string[],
    limit: number,
    seenSessions: Set<string>,
    out: SessionSearchHit[],
  ): number {
    let scanned = 0;
    for (const row of rows) {
      scanned += 1;
      if (!visibleSessionIds.has(row.session_id)) continue;
      if (seenSessions.has(row.session_id)) continue;
      const lowerContent = row.content.toLowerCase();
      if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
      seenSessions.add(row.session_id);
      out.push({
        sessionId: row.session_id,
        messageId: row.message_id,
        role: row.role,
        createdAt: row.created_at,
        content: row.content,
      });
      if (out.length >= limit) break;
    }
    return scanned;
  }

  private searchWithFts(
    trigramTerms: readonly string[],
    shortTerms: readonly string[],
    lowerTerms: readonly string[],
    visibleSessionIds: ReadonlySet<string>,
    limit: number,
  ): SessionSearchHit[] {
    const ftsQuery = trigramTerms.map(escapeFts5Phrase).join(' AND ');
    const shortClauses: string[] = [];
    const shortParams: SQLInputValue[] = [];
    for (const shortTerm of shortTerms) {
      shortClauses.push("LOWER(m.content) LIKE ? ESCAPE '\\'");
      shortParams.push(`%${escapeSqlLike(shortTerm.toLowerCase())}%`);
    }

    const hits: SessionSearchHit[] = [];
    const seenSessions = new Set<string>();

    if (visibleSessionIds.size <= SMALL_VISIBLE_SESSION_LIMIT) {
      const visibleList = [...visibleSessionIds];
      const placeholders = visibleList.map(() => '?').join(', ');
      const whereClauses = [
        'search_messages_fts MATCH ?',
        `m.session_id IN (${placeholders})`,
        ...shortClauses,
      ];
      const rawLimit = Math.min(FTS_PAGE_SIZE * FTS_MAX_PAGES, Math.max(limit * 4, 80));
      const stmt = this.db.prepare(`
        SELECT m.session_id, m.message_id, m.role, m.created_at, m.content
        FROM search_messages_fts
        JOIN search_messages m ON m.rowid = search_messages_fts.rowid
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY m.session_updated_at_ms DESC, m.rowid DESC
        LIMIT ?
      `);
      this.collectHits(
        stmt.iterate(
          ftsQuery,
          ...visibleList,
          ...shortParams,
          rawLimit,
        ) as unknown as Iterable<SearchMessageDbRow>,
        visibleSessionIds,
        lowerTerms,
        limit,
        seenSessions,
        hits,
      );
      return hits;
    }

    // Large visible sets (> 200): avoid binding thousands of IN (?) placeholders.
    // Scan bounded pages (max 3 * 120 = 360 rows) and filter via O(1) JS Set lookup.
    const whereClauses = ['search_messages_fts MATCH ?', ...shortClauses];
    const stmt = this.db.prepare(`
      SELECT m.session_id, m.message_id, m.role, m.created_at, m.content
      FROM search_messages_fts
      JOIN search_messages m ON m.rowid = search_messages_fts.rowid
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY m.session_updated_at_ms DESC, m.rowid DESC
      LIMIT ? OFFSET ?
    `);
    for (let page = 0; page < FTS_MAX_PAGES && hits.length < limit; page += 1) {
      const offset = page * FTS_PAGE_SIZE;
      const pageRows = stmt.all(
        ftsQuery,
        ...shortParams,
        FTS_PAGE_SIZE,
        offset,
      ) as unknown as SearchMessageDbRow[];
      this.collectHits(pageRows, visibleSessionIds, lowerTerms, limit, seenSessions, hits);
      if (pageRows.length < FTS_PAGE_SIZE) break;
    }
    return hits;
  }

  private searchShortTermsBounded(
    shortTerms: readonly string[],
    lowerTerms: readonly string[],
    visibleSessionIds: ReadonlySet<string>,
    limit: number,
  ): SessionSearchHit[] {
    const whereClauses: string[] = [];
    const params: SQLInputValue[] = [SHORT_TERM_RECENT_WINDOW];

    if (visibleSessionIds.size <= SMALL_VISIBLE_SESSION_LIMIT) {
      const visibleList = [...visibleSessionIds];
      whereClauses.push(`session_id IN (${visibleList.map(() => '?').join(', ')})`);
      params.push(...visibleList);
    }
    for (const shortTerm of shortTerms) {
      whereClauses.push("LOWER(content) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLike(shortTerm.toLowerCase())}%`);
    }

    const stmt = this.db.prepare(`
      WITH recent AS (
        SELECT rowid, session_id, message_id, role, created_at, session_updated_at_ms, content
        FROM search_messages
        ORDER BY session_updated_at_ms DESC, rowid DESC
        LIMIT ?
      )
      SELECT session_id, message_id, role, created_at, content
      FROM recent
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY session_updated_at_ms DESC, rowid DESC
    `);

    const hits: SessionSearchHit[] = [];
    const seenSessions = new Set<string>();
    this.collectHits(
      stmt.iterate(...params) as unknown as Iterable<SearchMessageDbRow>,
      visibleSessionIds,
      lowerTerms,
      limit,
      seenSessions,
      hits,
    );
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
        : this.searchShortTermsBounded(shortTerms, lowerTerms, options.visibleSessionIds, limit);
    return { hits, revision };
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
