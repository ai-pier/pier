import type { DatabaseSync } from 'node:sqlite';
import { compareIsoTimestamps } from '@ai-pier/core';
import {
  createSafeCursorMap,
  isForbiddenReadCursorKey,
  normalizeReadCursorPrincipal,
  normalizeReadCursorSessionIds,
  normalizeReadCursorUpdates,
  type ReadCursorWriteResult,
  type SessionReadCursorStore,
} from './read-cursors.ts';

export class SqliteSessionReadCursorStore implements SessionReadCursorStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_read_cursors (
        principal_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        read_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (principal_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_read_cursors_principal_updated
        ON session_read_cursors(principal_id, updated_at);
    `);
  }

  async get(principalId: string, sessionIds?: readonly string[]): Promise<Record<string, string>> {
    const principal = normalizeReadCursorPrincipal(principalId);
    const filteredIds = normalizeReadCursorSessionIds(sessionIds);
    const result = createSafeCursorMap();
    if (filteredIds !== undefined) {
      if (filteredIds.length === 0) return result;
      const placeholders = filteredIds.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT session_id, read_at
           FROM session_read_cursors
           WHERE principal_id = ? AND session_id IN (${placeholders})`,
        )
        .all(principal, ...filteredIds) as Array<{ session_id: string; read_at: string }>;
      for (const row of rows) {
        if (!isForbiddenReadCursorKey(row.session_id)) {
          result[row.session_id] = row.read_at;
        }
      }
      return result;
    }
    const rows = this.db
      .prepare(
        `SELECT session_id, read_at
         FROM session_read_cursors
         WHERE principal_id = ?`,
      )
      .all(principal) as Array<{ session_id: string; read_at: string }>;
    for (const row of rows) {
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
    const selectStmt = this.db.prepare(
      `SELECT read_at FROM session_read_cursors WHERE principal_id = ? AND session_id = ?`,
    );
    const upsertStmt = this.db.prepare(
      `INSERT INTO session_read_cursors (principal_id, session_id, read_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (principal_id, session_id)
       DO UPDATE SET read_at = excluded.read_at, updated_at = excluded.updated_at`,
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { sessionId, readAt } of entries) {
        const existing = selectStmt.get(principal, sessionId) as { read_at?: string } | undefined;
        if (!existing?.read_at || compareIsoTimestamps(readAt, existing.read_at) > 0) {
          upsertStmt.run(principal, sessionId, readAt, now);
          cursors[sessionId] = readAt;
          changed[sessionId] = readAt;
        } else {
          cursors[sessionId] = existing.read_at;
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { cursors, changed };
  }
}
