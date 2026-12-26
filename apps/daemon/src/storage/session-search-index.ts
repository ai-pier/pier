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
  selectBalancedSearchHits,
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

const MAX_RAW_CANDIDATES = 500;

export class SqliteSessionSearchIndex implements SessionSearchStorage {
  private readonly db: DatabaseSync;
  private closed = false;
  private revisionCounter = 0;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(stateDir, 'search.sqlite'));
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA auto_vacuum = INCREMENTAL;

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
        content TEXT NOT NULL,
        UNIQUE(session_id, message_id)
      );

      CREATE INDEX IF NOT EXISTS search_messages_session_idx
        ON search_messages(session_id, created_at DESC);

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
  }

  private assertOpen(): boolean {
    return !this.closed && this.db.isOpen;
  }

  async getIndexedUpdatedAt(sessionId: string): Promise<string | undefined> {
    if (!this.assertOpen()) return undefined;
    const row = this.db
      .prepare('SELECT session_updated_at FROM indexed_sessions WHERE session_id = ?')
      .get(sessionId) as { session_updated_at?: string } | undefined;
    return row?.session_updated_at;
  }

  async countIndexedSessions(visibleSessionIds: ReadonlySet<string>): Promise<number> {
    if (!this.assertOpen() || visibleSessionIds.size === 0) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM indexed_sessions
         WHERE session_id IN (SELECT value FROM json_each(?))`,
      )
      .get(JSON.stringify([...visibleSessionIds])) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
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
      return false;
    }

    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM search_messages WHERE session_id = ?').run(sessionId);
      if (messages.length > 0) {
        const insert = this.db.prepare(
          `INSERT INTO search_messages (session_id, message_id, role, created_at, content)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const msg of messages) {
          insert.run(sessionId, msg.messageId, msg.role, msg.createdAt, msg.content);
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
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(MAX(indexed_at), '') AS max_indexed_at
         FROM indexed_sessions`,
      )
      .get() as { count?: number; max_indexed_at?: string } | undefined;
    return `sqlite:${this.revisionCounter}:${Number(row?.count ?? 0)}:${row?.max_indexed_at ?? ''}`;
  }

  async search(options: SessionSearchQueryOptions): Promise<SessionSearchQueryResult> {
    const revision = await this.getRevision();
    if (!this.assertOpen() || options.visibleSessionIds.size === 0 || options.limit <= 0) {
      return { hits: [], revision };
    }
    const { terms, trigramTerms, shortTerms } = parseSearchTerms(options.query);
    if (terms.length === 0) {
      return { hits: [], revision };
    }

    const visibleJson = JSON.stringify([...options.visibleSessionIds]);
    const rawLimit = Math.min(MAX_RAW_CANDIDATES, Math.max(options.limit * 8, 64));
    const params: SQLInputValue[] = [];
    let sql: string;

    if (trigramTerms.length > 0) {
      const ftsQuery = trigramTerms.map(escapeFts5Phrase).join(' AND ');
      const whereClauses: string[] = [
        'search_messages_fts MATCH ?',
        'm.session_id IN (SELECT value FROM json_each(?))',
      ];
      params.push(ftsQuery, visibleJson);
      for (const shortTerm of shortTerms) {
        whereClauses.push("LOWER(m.content) LIKE ? ESCAPE '\\'");
        params.push(`%${escapeSqlLike(shortTerm.toLowerCase())}%`);
      }
      params.push(rawLimit);
      sql = `
        SELECT m.session_id, m.message_id, m.role, m.created_at, m.content
        FROM search_messages_fts
        JOIN search_messages m ON m.rowid = search_messages_fts.rowid
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY m.created_at DESC, m.rowid DESC
        LIMIT ?
      `;
    } else {
      const whereClauses: string[] = ['m.session_id IN (SELECT value FROM json_each(?))'];
      params.push(visibleJson);
      for (const shortTerm of shortTerms) {
        whereClauses.push("LOWER(m.content) LIKE ? ESCAPE '\\'");
        params.push(`%${escapeSqlLike(shortTerm.toLowerCase())}%`);
      }
      params.push(rawLimit);
      sql = `
        SELECT m.session_id, m.message_id, m.role, m.created_at, m.content
        FROM search_messages m
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY m.created_at DESC, m.rowid DESC
        LIMIT ?
      `;
    }

    const rawRows = this.db.prepare(sql).all(...params) as unknown as SearchMessageDbRow[];
    const lowerTerms = terms.map((term) => term.toLowerCase());
    const verified: SessionSearchHit[] = [];
    for (const row of rawRows) {
      const lowerContent = row.content.toLowerCase();
      if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
      verified.push({
        sessionId: row.session_id,
        messageId: row.message_id,
        role: row.role,
        createdAt: row.created_at,
        content: row.content,
      });
    }

    return {
      hits: selectBalancedSearchHits(verified, options.limit),
      revision,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.db.isOpen) {
        this.db.close();
      }
    } catch {
      /* Ignore already-closed handle */
    }
  }
}
