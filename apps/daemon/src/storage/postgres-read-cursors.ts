import { compareIsoTimestamps } from '@ai-pier/core';
import type { PgRunner } from './postgres.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import {
  createSafeCursorMap,
  isForbiddenReadCursorKey,
  normalizeReadCursorPrincipal,
  normalizeReadCursorSessionIds,
  normalizeReadCursorUpdates,
  type ReadCursorWriteResult,
  type SessionReadCursorStore,
} from './read-cursors.ts';

export class PostgresSessionReadCursorStore implements SessionReadCursorStore {
  private readonly runner: PgRunner;
  private readonly tables: PostgresTableNames;

  constructor(runner: PgRunner, tables: PostgresTableNames) {
    this.runner = runner;
    this.tables = tables;
  }

  async get(principalId: string, sessionIds?: readonly string[]): Promise<Record<string, string>> {
    const principal = normalizeReadCursorPrincipal(principalId);
    const filteredIds = normalizeReadCursorSessionIds(sessionIds);
    const result = createSafeCursorMap();
    if (filteredIds !== undefined) {
      if (filteredIds.length === 0) return result;
      const res = await this.runner.query<{ session_id: string; read_at: string }>(
        `SELECT session_id, read_at
         FROM ${this.tables.sessionReadCursors}
         WHERE principal_id = $1 AND session_id = ANY($2::text[])`,
        [principal, filteredIds],
      );
      for (const row of res.rows) {
        if (!isForbiddenReadCursorKey(row.session_id)) {
          result[row.session_id] = row.read_at;
        }
      }
      return result;
    }
    const res = await this.runner.query<{ session_id: string; read_at: string }>(
      `SELECT session_id, read_at
       FROM ${this.tables.sessionReadCursors}
       WHERE principal_id = $1`,
      [principal],
    );
    for (const row of res.rows) {
      if (!isForbiddenReadCursorKey(row.session_id)) {
        result[row.session_id] = row.read_at;
      }
    }
    return result;
  }

  async markRead(
    principalId: string,
    updates: Readonly<Record<string, string>>,
  ): Promise<ReadCursorWriteResult> {
    const principal = normalizeReadCursorPrincipal(principalId);
    const entries = normalizeReadCursorUpdates(updates);
    const cursors = createSafeCursorMap();
    const changed = createSafeCursorMap();
    if (entries.length === 0) return { cursors, changed };

    const now = new Date().toISOString();
    const sessionIds = entries.map((entry) => entry.sessionId);

    await this.runner.transaction(async (tx) => {
      const existingRes = await tx.query<{ session_id: string; read_at: string }>(
        `SELECT session_id, read_at
         FROM ${this.tables.sessionReadCursors}
         WHERE principal_id = $1 AND session_id = ANY($2::text[])`,
        [principal, sessionIds],
      );
      const existingMap = new Map<string, string>();
      for (const row of existingRes.rows) {
        existingMap.set(row.session_id, row.read_at);
      }

      for (const { sessionId, readAt } of entries) {
        const previous = existingMap.get(sessionId);
        if (previous && compareIsoTimestamps(readAt, previous) <= 0) {
          cursors[sessionId] = previous;
          continue;
        }
        const upsertRes = await tx.query<{ read_at: string }>(
          `INSERT INTO ${this.tables.sessionReadCursors} (principal_id, session_id, read_at, updated_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (principal_id, session_id)
           DO UPDATE SET
             read_at = CASE
               WHEN EXCLUDED.read_at > ${this.tables.sessionReadCursors}.read_at THEN EXCLUDED.read_at
               ELSE ${this.tables.sessionReadCursors}.read_at
             END,
             updated_at = CASE
               WHEN EXCLUDED.read_at > ${this.tables.sessionReadCursors}.read_at THEN EXCLUDED.updated_at
               ELSE ${this.tables.sessionReadCursors}.updated_at
             END
           RETURNING read_at`,
          [principal, sessionId, readAt, now],
        );
        const persisted = upsertRes.rows[0]?.read_at ?? readAt;
        cursors[sessionId] = persisted;
        if (!previous || compareIsoTimestamps(persisted, previous) > 0) {
          changed[sessionId] = persisted;
        }
      }
    });

    return { cursors, changed };
  }
}
