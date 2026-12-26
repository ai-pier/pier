import type { PgRunner } from './postgres.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import {
  escapeSqlLike,
  parseSearchTerms,
  type SearchableMessageRow,
} from './session-search-text.ts';
import {
  SESSION_SEARCH_MAX_LIMIT,
  selectBalancedSearchHits,
  type SessionSearchHit,
  type SessionSearchQueryOptions,
  type SessionSearchQueryResult,
  type SessionSearchStorage,
} from './session-search-types.ts';

interface PgSearchRow extends Record<string, unknown> {
  session_id: string;
  message_id: string;
  role: 'user' | 'assistant';
  created_at: string;
  content: string;
}

const PG_RECENT_WINDOW = 4_000;
const MAX_RAW_CANDIDATES = 240;
const INSERT_BATCH_SIZE = 200;

export class PostgresSessionSearchStorage implements SessionSearchStorage {
  private readonly runner: PgRunner;
  private readonly tables: Pick<
    PostgresTableNames,
    'sessionSearchSessions' | 'sessionSearchMessages'
  >;
  private closed = false;

  constructor(
    runner: PgRunner,
    tables: Pick<PostgresTableNames, 'sessionSearchSessions' | 'sessionSearchMessages'>,
  ) {
    this.runner = runner;
    this.tables = tables;
  }

  async getIndexedUpdatedAt(sessionId: string): Promise<string | undefined> {
    if (this.closed) return undefined;
    const res = await this.runner.query<{ session_updated_at: string }>(
      `SELECT session_updated_at FROM ${this.tables.sessionSearchSessions} WHERE session_id = $1`,
      [sessionId],
    );
    return res.rows[0]?.session_updated_at;
  }

  async getAllIndexedUpdatedAt(): Promise<Map<string, string>> {
    if (this.closed) return new Map();
    const res = await this.runner.query<{ session_id: string; session_updated_at: string }>(
      `SELECT session_id, session_updated_at FROM ${this.tables.sessionSearchSessions}`,
    );
    const map = new Map<string, string>();
    for (const row of res.rows) {
      map.set(row.session_id, row.session_updated_at);
    }
    return map;
  }

  async countIndexedSessions(visibleSessionIds: ReadonlySet<string>): Promise<number> {
    if (this.closed || visibleSessionIds.size === 0) return 0;
    const res = await this.runner.query<{ count: string | number }>(
      `SELECT COUNT(*) AS count
       FROM ${this.tables.sessionSearchSessions}
       WHERE session_id = ANY($1::text[])`,
      [[...visibleSessionIds]],
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  async upsertSession(
    sessionId: string,
    sessionUpdatedAt: string,
    messages: readonly SearchableMessageRow[],
  ): Promise<boolean> {
    if (this.closed) return false;
    return this.runner.transaction(async (tx) => {
      const existing = await tx.query<{ session_updated_at: string; message_count: number }>(
        `SELECT session_updated_at, message_count
         FROM ${this.tables.sessionSearchSessions}
         WHERE session_id = $1`,
        [sessionId],
      );
      const row = existing.rows[0];
      if (
        row &&
        row.session_updated_at === sessionUpdatedAt &&
        Number(row.message_count) === messages.length
      ) {
        return false;
      }

      const now = new Date().toISOString();
      await tx.query(`DELETE FROM ${this.tables.sessionSearchMessages} WHERE session_id = $1`, [
        sessionId,
      ]);

      for (let offset = 0; offset < messages.length; offset += INSERT_BATCH_SIZE) {
        const batch = messages.slice(offset, offset + INSERT_BATCH_SIZE);
        const placeholders: string[] = [];
        const params: unknown[] = [];
        let paramIdx = 1;
        for (const msg of batch) {
          placeholders.push(
            `($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4})`,
          );
          params.push(sessionId, msg.messageId, msg.role, msg.createdAt, msg.content);
          paramIdx += 5;
        }
        await tx.query(
          `INSERT INTO ${this.tables.sessionSearchMessages}
            (session_id, message_id, role, created_at, content)
           VALUES ${placeholders.join(', ')}`,
          params,
        );
      }

      await tx.query(
        `INSERT INTO ${this.tables.sessionSearchSessions}
          (session_id, session_updated_at, message_count, indexed_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (session_id) DO UPDATE SET
           session_updated_at = EXCLUDED.session_updated_at,
           message_count = EXCLUDED.message_count,
           indexed_at = EXCLUDED.indexed_at`,
        [sessionId, sessionUpdatedAt, messages.length, now],
      );
      return true;
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (this.closed) return;
    await this.runner.transaction(async (tx) => {
      await tx.query(`DELETE FROM ${this.tables.sessionSearchMessages} WHERE session_id = $1`, [
        sessionId,
      ]);
      await tx.query(`DELETE FROM ${this.tables.sessionSearchSessions} WHERE session_id = $1`, [
        sessionId,
      ]);
    });
  }

  async getRevision(): Promise<string> {
    if (this.closed) return 'closed';
    const res = await this.runner.query<{ count: string | number; max_indexed_at: string }>(
      `SELECT COUNT(*) AS count, COALESCE(MAX(indexed_at), '') AS max_indexed_at
       FROM ${this.tables.sessionSearchSessions}`,
    );
    const row = res.rows[0];
    return `pg:${Number(row?.count ?? 0)}:${row?.max_indexed_at ?? ''}`;
  }

  async search(options: SessionSearchQueryOptions): Promise<SessionSearchQueryResult> {
    const revision = await this.getRevision();
    const limit = Math.min(SESSION_SEARCH_MAX_LIMIT, Math.max(0, Math.trunc(options.limit)));
    if (this.closed || options.visibleSessionIds.size === 0 || limit <= 0) {
      return { hits: [], revision };
    }
    const { terms, trigramTerms } = parseSearchTerms(options.query);
    if (terms.length === 0) {
      return { hits: [], revision };
    }

    const params: unknown[] = [[...options.visibleSessionIds]];
    const whereClauses: string[] = ['session_id = ANY($1::text[])'];
    for (const term of terms) {
      params.push(`%${escapeSqlLike(term)}%`);
      whereClauses.push(`content ILIKE $${params.length} ESCAPE '\\'`);
    }
    const rawLimit = Math.min(MAX_RAW_CANDIDATES, Math.max(limit * 4, 60));

    let sql: string;
    if (trigramTerms.length === 0) {
      params.push(PG_RECENT_WINDOW, rawLimit);
      sql = `
        WITH recent AS (
          SELECT session_id, message_id, role, created_at, content
          FROM ${this.tables.sessionSearchMessages}
          WHERE session_id = ANY($1::text[])
          ORDER BY created_at DESC, message_id DESC
          LIMIT $${params.length - 1}
        )
        SELECT session_id, message_id, role, created_at, content
        FROM recent
        WHERE ${whereClauses.slice(1).join(' AND ')}
        ORDER BY created_at DESC, message_id DESC
        LIMIT $${params.length}
      `;
    } else {
      params.push(rawLimit);
      sql = `
        SELECT session_id, message_id, role, created_at, content
        FROM ${this.tables.sessionSearchMessages}
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY created_at DESC, message_id DESC
        LIMIT $${params.length}
      `;
    }

    const res = await this.runner.query<PgSearchRow>(sql, params);
    const hits: SessionSearchHit[] = res.rows.map((row) => ({
      sessionId: row.session_id,
      messageId: row.message_id,
      role: row.role,
      createdAt: row.created_at,
      content: row.content,
    }));

    return {
      hits: selectBalancedSearchHits(hits, limit),
      revision,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
