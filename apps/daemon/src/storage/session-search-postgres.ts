import type { PgRunner } from './postgres.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import { planSessionSearchUpsert } from './session-search-merge.ts';
import {
  escapeSqlLike,
  parseSearchTerms,
  parseSearchTimestampMs,
  SESSION_SEARCH_MAX_MESSAGES_PER_SESSION,
  type SearchableMessageRow,
} from './session-search-text.ts';
import {
  SESSION_SEARCH_MAX_LIMIT,
  type IndexedSessionMeta,
  type SessionSearchCheckpointMode,
  type SessionSearchCoverage,
  type SessionSearchHit,
  type SessionSearchQueryOptions,
  type SessionSearchQueryResult,
  type SessionSearchStorage,
  type SessionSearchUpsertOptions,
  type SessionSearchUpsertOutcome,
} from './session-search-types.ts';

interface PgExistingSearchRow extends Record<string, unknown> {
  message_id: string;
  role: 'user' | 'assistant';
  created_at: string;
  created_at_ms: string | number;
  message_seq: number;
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

  async getIndexedSessionMeta(sessionId: string): Promise<IndexedSessionMeta | undefined> {
    if (this.closed) return undefined;
    const res = await this.runner.query<{
      session_updated_at: string;
      session_updated_at_ms: string | number;
      message_count: number;
      content_fingerprint: string;
      index_version: string | number;
      coverage: string;
    }>(
      `SELECT session_updated_at, session_updated_at_ms, message_count, content_fingerprint, index_version, coverage
       FROM ${this.tables.sessionSearchSessions}
       WHERE session_id = $1`,
      [sessionId],
    );
    const row = res.rows[0];
    if (!row || Number(row.message_count) < 0) return undefined;
    return {
      sessionUpdatedAt: row.session_updated_at,
      sessionUpdatedAtMs: Number(row.session_updated_at_ms ?? 0),
      indexVersion: Number(row.index_version ?? 0),
      coverage: row.coverage === 'tail' ? 'tail' : 'full',
      contentFingerprint: row.content_fingerprint ?? '',
    };
  }

  async getAllIndexedMeta(): Promise<Map<string, IndexedSessionMeta>> {
    if (this.closed) return new Map();
    const res = await this.runner.query<{
      session_id: string;
      session_updated_at: string;
      session_updated_at_ms: string | number;
      message_count: number;
      content_fingerprint: string;
      index_version: string | number;
      coverage: string;
    }>(
      `SELECT session_id, session_updated_at, session_updated_at_ms, message_count, content_fingerprint, index_version, coverage
       FROM ${this.tables.sessionSearchSessions}`,
    );
    const map = new Map<string, IndexedSessionMeta>();
    for (const row of res.rows) {
      if (Number(row.message_count) < 0) continue;
      map.set(row.session_id, {
        sessionUpdatedAt: row.session_updated_at,
        sessionUpdatedAtMs: Number(row.session_updated_at_ms ?? 0),
        indexVersion: Number(row.index_version ?? 0),
        coverage: row.coverage === 'tail' ? 'tail' : 'full',
        contentFingerprint: row.content_fingerprint ?? '',
      });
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
    return (
      (await this.upsertSessionWithOutcome(sessionId, sessionUpdatedAt, messages, options)) ===
      'applied'
    );
  }

  async upsertSessionWithOutcome(
    sessionId: string,
    sessionUpdatedAt: string,
    messages: readonly SearchableMessageRow[],
    options?: SessionSearchUpsertOptions,
  ): Promise<SessionSearchUpsertOutcome> {
    if (this.closed) return 'rejected';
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
    const incomingCoverage: SessionSearchCoverage =
      options?.coverage ?? (preserveHeadUserCount > 0 ? 'tail' : 'full');

    return this.runner.transaction(async (tx) => {
      const now = new Date().toISOString();
      // Acquire a per-session row lock before diffing to serialize concurrent upserts on the same session.
      await tx.query(
        `INSERT INTO ${this.tables.sessionSearchSessions}
          (session_id, session_updated_at, session_updated_at_ms, message_count, content_fingerprint, index_version, coverage, indexed_at)
         VALUES ($1, '', 0, -1, '', 0, 'full', $2)
         ON CONFLICT (session_id) DO NOTHING`,
        [sessionId, now],
      );
      const existing = await tx.query<{
        session_updated_at: string;
        session_updated_at_ms: string | number;
        message_count: number;
        content_fingerprint: string;
        index_version: string | number;
        coverage: string;
      }>(
        `SELECT session_updated_at, session_updated_at_ms, message_count, content_fingerprint, index_version, coverage
         FROM ${this.tables.sessionSearchSessions}
         WHERE session_id = $1
         FOR UPDATE`,
        [sessionId],
      );
      const row = existing.rows[0];
      const hasExisting = Boolean(row && Number(row.message_count) >= 0);

      const existingRows = await tx.query<PgExistingSearchRow>(
        `SELECT message_id, role, created_at, created_at_ms, message_seq, content
         FROM ${this.tables.sessionSearchMessages}
         WHERE session_id = $1`,
        [sessionId],
      );

      const plan = planSessionSearchUpsert({
        existingSession:
          hasExisting && row
            ? {
                sessionUpdatedAt: row.session_updated_at,
                sessionUpdatedAtMs: Number(row.session_updated_at_ms ?? 0),
                indexVersion: Number(row.index_version ?? 0),
                coverage: row.coverage === 'tail' ? 'tail' : 'full',
                contentFingerprint: row.content_fingerprint ?? '',
              }
            : undefined,
        existingMessageCount: hasExisting && row ? Number(row.message_count) : 0,
        existingRows: existingRows.rows.map((prev) => ({
          messageId: prev.message_id,
          role: prev.role,
          createdAt: prev.created_at,
          createdAtMs: Number(prev.created_at_ms ?? 0),
          messageSeq: Number(prev.message_seq ?? 0),
          content: prev.content,
        })),
        incomingUpdatedAt: sessionUpdatedAt,
        incomingMessages: nextMessages,
        options: {
          preserveHeadUserCount,
          maxMessages,
          coverage: incomingCoverage,
          expectedIndexVersion: options?.expectedIndexVersion,
        },
      });

      if (plan.action !== 'apply') {
        if (!hasExisting) {
          await tx.query(
            `DELETE FROM ${this.tables.sessionSearchSessions}
             WHERE session_id = $1 AND message_count < 0`,
            [sessionId],
          );
        }
        return plan.action === 'noop' ? 'noop' : 'rejected';
      }

      const existingById = new Map<string, PgExistingSearchRow>();
      for (const prev of existingRows.rows) {
        existingById.set(prev.message_id, prev);
      }

      const toDelete: string[] = [];
      for (const messageId of existingById.keys()) {
        if (!plan.keepIds.has(messageId)) toDelete.push(messageId);
      }
      toDelete.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (toDelete.length > 0) {
        await tx.query(
          `DELETE FROM ${this.tables.sessionSearchMessages}
           WHERE session_id = $1 AND message_id = ANY($2::text[])`,
          [sessionId, toDelete],
        );
      }

      const toUpsert: Array<SearchableMessageRow & { createdAtMs: number; messageSeq: number }> =
        [];
      for (let seq = 0; seq < plan.finalOrdered.length; seq += 1) {
        const msg = plan.finalOrdered[seq]!;
        const createdAtMs = parseSearchTimestampMs(msg.createdAt);
        const prev = existingById.get(msg.messageId);
        if (
          !prev ||
          prev.role !== msg.role ||
          prev.created_at !== msg.createdAt ||
          Number(prev.created_at_ms) !== createdAtMs ||
          Number(prev.message_seq) !== seq ||
          prev.content !== msg.content
        ) {
          toUpsert.push({ ...msg, createdAtMs, messageSeq: seq });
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
            `($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5}, $${paramIdx + 6})`,
          );
          params.push(
            sessionId,
            msg.messageId,
            msg.role,
            msg.createdAt,
            msg.createdAtMs,
            msg.messageSeq,
            msg.content,
          );
          paramIdx += 7;
        }
        await tx.query(
          `INSERT INTO ${this.tables.sessionSearchMessages}
            (session_id, message_id, role, created_at, created_at_ms, message_seq, content)
           VALUES ${placeholders.join(', ')}
           ON CONFLICT (session_id, message_id) DO UPDATE SET
             role = EXCLUDED.role,
             created_at = EXCLUDED.created_at,
             created_at_ms = EXCLUDED.created_at_ms,
             message_seq = EXCLUDED.message_seq,
             content = EXCLUDED.content
           WHERE (
             ${this.tables.sessionSearchMessages}.role,
             ${this.tables.sessionSearchMessages}.created_at,
             ${this.tables.sessionSearchMessages}.created_at_ms,
             ${this.tables.sessionSearchMessages}.message_seq,
             ${this.tables.sessionSearchMessages}.content
           ) IS DISTINCT FROM (
             EXCLUDED.role,
             EXCLUDED.created_at,
             EXCLUDED.created_at_ms,
             EXCLUDED.message_seq,
             EXCLUDED.content
           )`,
          params,
        );
      }

      await tx.query(
        `UPDATE ${this.tables.sessionSearchSessions}
         SET session_updated_at = $2,
             session_updated_at_ms = $3,
             message_count = $4,
             content_fingerprint = $5,
             index_version = $6,
             coverage = $7,
             indexed_at = $8
         WHERE session_id = $1`,
        [
          sessionId,
          sessionUpdatedAt,
          plan.effectiveSessionUpdatedAtMs,
          plan.keepIds.size,
          plan.finalFingerprint,
          plan.nextIndexVersion,
          plan.nextCoverage,
          now,
        ],
      );
      return 'applied';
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
          SELECT
            m.session_id,
            m.message_id,
            m.role,
            m.created_at,
            m.created_at_ms,
            m.message_seq,
            m.content,
            s.session_updated_at_ms
          FROM ${this.tables.sessionSearchMessages} m
          JOIN ${this.tables.sessionSearchSessions} s ON s.session_id = m.session_id
          WHERE m.session_id = ANY($1::text[])
          ORDER BY s.session_updated_at_ms DESC, m.created_at_ms DESC, m.message_seq DESC, m.message_id DESC
          LIMIT $${params.length - 1}
        ),
        deduped AS (
          SELECT DISTINCT ON (m.session_id)
            m.session_id,
            m.message_id,
            m.role,
            m.created_at,
            m.created_at_ms,
            m.message_seq,
            m.content,
            m.session_updated_at_ms
          FROM recent m
          WHERE ${likeClauses.join(' AND ')}
          ORDER BY m.session_id, m.created_at_ms DESC, m.message_seq DESC, m.message_id DESC
        )
        SELECT session_id, message_id, role, created_at, content
        FROM deduped
        ORDER BY session_updated_at_ms DESC, created_at_ms DESC, message_seq DESC, message_id DESC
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
            m.created_at_ms,
            m.message_seq,
            m.content,
            s.session_updated_at_ms
          FROM ${this.tables.sessionSearchMessages} m
          JOIN ${this.tables.sessionSearchSessions} s ON s.session_id = m.session_id
          WHERE m.session_id = ANY($1::text[])
            AND ${likeClauses.join(' AND ')}
          ORDER BY m.session_id, m.created_at_ms DESC, m.message_seq DESC, m.message_id DESC
        )
        SELECT session_id, message_id, role, created_at, content
        FROM deduped
        ORDER BY session_updated_at_ms DESC, created_at_ms DESC, message_seq DESC, message_id DESC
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
