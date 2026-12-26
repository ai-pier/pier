import type { PgRunner } from './postgres.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import {
  escapeSqlLike,
  mergeWithPreservedHeadUsers,
  parseSearchTerms,
  SESSION_SEARCH_MAX_MESSAGES_PER_SESSION,
  type SearchableMessageRow,
} from './session-search-text.ts';
import {
  SESSION_SEARCH_MAX_LIMIT,
  type SessionSearchCheckpointMode,
  type SessionSearchHit,
  type SessionSearchQueryOptions,
  type SessionSearchQueryResult,
  type SessionSearchStorage,
  type SessionSearchUpsertOptions,
} from './session-search-types.ts';

interface PgExistingSearchRow extends Record<string, unknown> {
  message_id: string;
  role: 'user' | 'assistant';
  created_at: string;
  content: string;
}

interface PgSearchRow extends Record<string, unknown> {
  session_id: string;
  message_id: string;
  role: 'user' | 'assistant';
  created_at: string;
  content: string;
}

const PG_RECENT_WINDOW = 4_000;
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
    options?: SessionSearchUpsertOptions,
  ): Promise<boolean> {
    if (this.closed) return false;
    const deduped = new Map<string, SearchableMessageRow>();
    for (const msg of messages) {
      if (deduped.has(msg.messageId)) deduped.delete(msg.messageId);
      deduped.set(msg.messageId, msg);
    }
    const nextMessages = [...deduped.values()];
    const preserveHeadUserCount = Math.max(0, Math.trunc(options?.preserveHeadUserCount ?? 0));
    const maxMessages = Math.max(
      1,
      Math.trunc(options?.maxMessagesPerSession ?? SESSION_SEARCH_MAX_MESSAGES_PER_SESSION),
    );

    return this.runner.transaction(async (tx) => {
      const now = new Date().toISOString();
      // Acquire a per-session row lock before diffing to serialize concurrent upserts on the same session.
      await tx.query(
        `INSERT INTO ${this.tables.sessionSearchSessions}
          (session_id, session_updated_at, message_count, indexed_at)
         VALUES ($1, '', -1, $2)
         ON CONFLICT (session_id) DO NOTHING`,
        [sessionId, now],
      );
      const existing = await tx.query<{ session_updated_at: string; message_count: number }>(
        `SELECT session_updated_at, message_count
         FROM ${this.tables.sessionSearchSessions}
         WHERE session_id = $1
         FOR UPDATE`,
        [sessionId],
      );
      const row = existing.rows[0];
      if (
        row &&
        Number(row.message_count) >= 0 &&
        row.session_updated_at === sessionUpdatedAt &&
        (Number(row.message_count) === nextMessages.length ||
          (preserveHeadUserCount > 0 &&
            sessionUpdatedAt !== '' &&
            Number(row.message_count) >= nextMessages.length))
      ) {
        return false;
      }

      const existingRows = await tx.query<PgExistingSearchRow>(
        `SELECT message_id, role, created_at, content
         FROM ${this.tables.sessionSearchMessages}
         WHERE session_id = $1`,
        [sessionId],
      );
      const existingById = new Map<string, PgExistingSearchRow>();
      for (const prev of existingRows.rows) {
        existingById.set(prev.message_id, prev);
      }

      const { keptIncoming, keepIds } = mergeWithPreservedHeadUsers(
        existingRows.rows.map((prev) => ({
          messageId: prev.message_id,
          role: prev.role,
          createdAt: prev.created_at,
        })),
        nextMessages,
        preserveHeadUserCount,
        maxMessages,
      );

      const toDelete: string[] = [];
      for (const messageId of existingById.keys()) {
        if (!keepIds.has(messageId)) toDelete.push(messageId);
      }
      toDelete.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (toDelete.length > 0) {
        await tx.query(
          `DELETE FROM ${this.tables.sessionSearchMessages}
           WHERE session_id = $1 AND message_id = ANY($2::text[])`,
          [sessionId, toDelete],
        );
      }

      const toUpsert: SearchableMessageRow[] = [];
      for (const msg of keptIncoming) {
        const prev = existingById.get(msg.messageId);
        if (
          !prev ||
          prev.role !== msg.role ||
          prev.created_at !== msg.createdAt ||
          prev.content !== msg.content
        ) {
          toUpsert.push(msg);
        }
      }
      toUpsert.sort((a, b) => (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0));

      for (let offset = 0; offset < toUpsert.length; offset += INSERT_BATCH_SIZE) {
        const batch = toUpsert.slice(offset, offset + INSERT_BATCH_SIZE);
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
           VALUES ${placeholders.join(', ')}
           ON CONFLICT (session_id, message_id) DO UPDATE SET
             role = EXCLUDED.role,
             created_at = EXCLUDED.created_at,
             content = EXCLUDED.content
           WHERE (
             ${this.tables.sessionSearchMessages}.role,
             ${this.tables.sessionSearchMessages}.created_at,
             ${this.tables.sessionSearchMessages}.content
           ) IS DISTINCT FROM (
             EXCLUDED.role,
             EXCLUDED.created_at,
             EXCLUDED.content
           )`,
          params,
        );
      }

      await tx.query(
        `UPDATE ${this.tables.sessionSearchSessions}
         SET session_updated_at = $2,
             message_count = $3,
             indexed_at = $4
         WHERE session_id = $1`,
        [sessionId, sessionUpdatedAt, keepIds.size, now],
      );
      return true;
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (this.closed) return;
    await this.runner.transaction(async (tx) => {
      await tx.query(
        `SELECT session_id FROM ${this.tables.sessionSearchSessions}
         WHERE session_id = $1
         FOR UPDATE`,
        [sessionId],
      );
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
    const likeClauses: string[] = [];
    for (const term of terms) {
      params.push(`%${escapeSqlLike(term)}%`);
      likeClauses.push(`m.content ILIKE $${params.length} ESCAPE '\\'`);
    }

    let sql: string;
    if (trigramTerms.length === 0) {
      params.push(PG_RECENT_WINDOW, limit);
      sql = `
        WITH recent AS (
          SELECT m.session_id, m.message_id, m.role, m.created_at, m.content, s.session_updated_at
          FROM ${this.tables.sessionSearchMessages} m
          JOIN ${this.tables.sessionSearchSessions} s ON s.session_id = m.session_id
          WHERE m.session_id = ANY($1::text[])
          ORDER BY s.session_updated_at DESC, m.created_at DESC NULLS LAST, m.message_id DESC
          LIMIT $${params.length - 1}
        ),
        deduped AS (
          SELECT DISTINCT ON (m.session_id)
            m.session_id,
            m.message_id,
            m.role,
            m.created_at,
            m.content,
            m.session_updated_at
          FROM recent m
          WHERE ${likeClauses.join(' AND ')}
          ORDER BY m.session_id, m.created_at DESC NULLS LAST, m.message_id DESC
        )
        SELECT session_id, message_id, role, created_at, content
        FROM deduped
        ORDER BY session_updated_at DESC, created_at DESC NULLS LAST, message_id DESC
        LIMIT $${params.length}
      `;
    } else {
      params.push(limit);
      sql = `
        WITH deduped AS (
          SELECT DISTINCT ON (m.session_id)
            m.session_id,
            m.message_id,
            m.role,
            m.created_at,
            m.content,
            s.session_updated_at
          FROM ${this.tables.sessionSearchMessages} m
          JOIN ${this.tables.sessionSearchSessions} s ON s.session_id = m.session_id
          WHERE m.session_id = ANY($1::text[])
            AND ${likeClauses.join(' AND ')}
          ORDER BY m.session_id, m.created_at DESC NULLS LAST, m.message_id DESC
        )
        SELECT session_id, message_id, role, created_at, content
        FROM deduped
        ORDER BY session_updated_at DESC, created_at DESC NULLS LAST, message_id DESC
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

    return { hits, revision };
  }

  async checkpoint(_mode?: SessionSearchCheckpointMode): Promise<void> {}

  async optimize(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true;
  }
}
