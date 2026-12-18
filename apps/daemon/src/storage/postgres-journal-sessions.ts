import { isPermissionModeWithinCeiling } from '@ai-pier/core';
import {
  evaluatePermissionLockTransition,
  mapSessionIsolationRow,
  normalizeSessionIsolationInput,
  normalizeSessionTitleInput,
  sessionArchiveKey,
  sessionArchiveKeyBounds,
  mapArchivedSessionIds,
  validatePermissionLockInput,
} from './journal-logic.ts';
import { PostgresJournalAccess } from './postgres-journal-access.ts';
import type {
  SessionIsolationMetadata,
  SessionPermissionLock,
  SetSessionIsolationInput,
  SqlExecutor,
} from './types.ts';

export abstract class PostgresJournalSessions extends PostgresJournalAccess {
  async rememberSessionPermissionMode(sessionId: string, mode: string): Promise<void> {
    return this.runner.transaction((tx) => this.rememberPermission(tx, sessionId, mode));
  }

  protected async rememberPermission(tx: SqlExecutor, sessionId: string, mode: string) {
    const id = sessionId.trim();
    const permissionMode = mode.trim();
    if (!id || !permissionMode) return;
    const lockRes = await tx.query<{ max_permission_mode: string }>(
      `SELECT max_permission_mode FROM ${this.tables.sessionPermissionLocks} WHERE session_id = $1 FOR SHARE`,
      [id],
    );
    const lock = lockRes.rows[0];
    if (lock && !isPermissionModeWithinCeiling(permissionMode, lock.max_permission_mode)) {
      return;
    }
    await tx.query(
      `INSERT INTO ${this.tables.sessionPermissions} (session_id, permission_mode, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id) DO UPDATE
         SET permission_mode = EXCLUDED.permission_mode,
             updated_at = EXCLUDED.updated_at`,
      [id, permissionMode, new Date().toISOString()],
    );
  }

  async sessionPermissionMode(sessionId: string): Promise<string | undefined> {
    const id = sessionId.trim();
    if (!id) return undefined;
    const res = await this.runner.query<{ permission_mode: string }>(
      `SELECT permission_mode FROM ${this.tables.sessionPermissions} WHERE session_id = $1`,
      [id],
    );
    return res.rows[0]?.permission_mode;
  }

  async lockSessionPermissionMode(
    sessionId: string,
    maxPermissionMode: string,
  ): Promise<SessionPermissionLock> {
    return this.runner.transaction((tx) => this.lockPermission(tx, sessionId, maxPermissionMode));
  }

  protected async lockPermission(tx: SqlExecutor, sessionId: string, maxPermissionMode: string) {
    const { id, mode } = validatePermissionLockInput(sessionId, maxPermissionMode);
    const existingRes = await tx.query<{ max_permission_mode: string; locked_at: string }>(
      `SELECT max_permission_mode, locked_at
         FROM ${this.tables.sessionPermissionLocks}
        WHERE session_id = $1
        FOR UPDATE`,
      [id],
    );
    const existingRow = existingRes.rows[0];
    const existing = existingRow
      ? { maxPermissionMode: existingRow.max_permission_mode, lockedAt: existingRow.locked_at }
      : undefined;
    const now = new Date().toISOString();
    const transition = evaluatePermissionLockTransition(id, existing, mode, now);
    if (transition.action === 'unchanged') return transition.lock;
    if (transition.action === 'insert') {
      await tx.query(
        `INSERT INTO ${this.tables.sessionPermissionLocks} (session_id, max_permission_mode, locked_at)
         VALUES ($1, $2, $3)`,
        [id, mode, now],
      );
      return transition.lock;
    }
    await tx.query(
      `UPDATE ${this.tables.sessionPermissionLocks}
          SET max_permission_mode = $1, locked_at = $2
        WHERE session_id = $3`,
      [mode, now, id],
    );
    await tx.query(
      `INSERT INTO ${this.tables.sessionPermissions} (session_id, permission_mode, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id) DO UPDATE
         SET permission_mode = EXCLUDED.permission_mode,
             updated_at = EXCLUDED.updated_at`,
      [id, mode, now],
    );
    return transition.lock;
  }

  async sessionPermissionLock(sessionId: string): Promise<SessionPermissionLock | undefined> {
    const id = sessionId.trim();
    if (!id) return undefined;
    const res = await this.runner.query<{
      session_id: string;
      max_permission_mode: string;
      locked_at: string;
    }>(
      `SELECT session_id, max_permission_mode, locked_at
         FROM ${this.tables.sessionPermissionLocks}
        WHERE session_id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row
      ? {
          sessionId: row.session_id,
          maxPermissionMode: row.max_permission_mode,
          lockedAt: row.locked_at,
        }
      : undefined;
  }

  async allSessionPermissionLocks(): Promise<Map<string, SessionPermissionLock>> {
    const res = await this.runner.query<{
      session_id: string;
      max_permission_mode: string;
      locked_at: string;
    }>(
      `SELECT session_id, max_permission_mode, locked_at FROM ${this.tables.sessionPermissionLocks}`,
    );
    const out = new Map<string, SessionPermissionLock>();
    for (const row of res.rows) {
      out.set(row.session_id, {
        sessionId: row.session_id,
        maxPermissionMode: row.max_permission_mode,
        lockedAt: row.locked_at,
      });
    }
    return out;
  }

  async setSessionIsolation(
    sessionId: string,
    input: SetSessionIsolationInput,
    executor: SqlExecutor = this.runner,
  ): Promise<SessionIsolationMetadata> {
    const meta = normalizeSessionIsolationInput(sessionId, input, new Date().toISOString());
    await executor.query(
      `INSERT INTO ${this.tables.sessionIsolation}
         (session_id, visibility, ephemeral, delegated_owner_id, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id) DO UPDATE
         SET visibility = EXCLUDED.visibility,
             ephemeral = EXCLUDED.ephemeral,
             delegated_owner_id = EXCLUDED.delegated_owner_id,
             updated_at = EXCLUDED.updated_at`,
      [
        meta.sessionId,
        meta.visibility,
        meta.ephemeral,
        meta.delegatedOwnerId ?? null,
        meta.updatedAt,
      ],
    );
    return meta;
  }

  async sessionIsolation(sessionId: string): Promise<SessionIsolationMetadata | undefined> {
    const id = sessionId.trim();
    if (!id) return undefined;
    const res = await this.runner.query<{
      session_id: string;
      visibility: string;
      ephemeral: boolean;
      delegated_owner_id: string | null;
      updated_at: string;
    }>(
      `SELECT session_id, visibility, ephemeral, delegated_owner_id, updated_at
         FROM ${this.tables.sessionIsolation}
        WHERE session_id = $1`,
      [id],
    );
    return res.rows[0] ? mapSessionIsolationRow(res.rows[0]) : undefined;
  }

  async allSessionIsolations(): Promise<Map<string, SessionIsolationMetadata>> {
    const res = await this.runner.query<{
      session_id: string;
      visibility: string;
      ephemeral: boolean;
      delegated_owner_id: string | null;
      updated_at: string;
    }>(
      `SELECT session_id, visibility, ephemeral, delegated_owner_id, updated_at
         FROM ${this.tables.sessionIsolation}`,
    );
    const out = new Map<string, SessionIsolationMetadata>();
    for (const row of res.rows) {
      out.set(row.session_id, mapSessionIsolationRow(row));
    }
    return out;
  }

  async setSessionTitle(sessionId: string, title: string | null): Promise<string | null> {
    const normalized = normalizeSessionTitleInput(sessionId, title);
    if (normalized.title === null) {
      await this.runner.query(`DELETE FROM ${this.tables.sessionTitles} WHERE session_id = $1`, [
        normalized.id,
      ]);
      return null;
    }
    await this.runner.query(
      `INSERT INTO ${this.tables.sessionTitles} (session_id, title, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id) DO UPDATE
         SET title = EXCLUDED.title,
             updated_at = EXCLUDED.updated_at`,
      [normalized.id, normalized.title, new Date().toISOString()],
    );
    return normalized.title;
  }

  async sessionTitle(sessionId: string): Promise<string | undefined> {
    const id = sessionId.trim();
    if (!id) return undefined;
    const res = await this.runner.query<{ title: string }>(
      `SELECT title FROM ${this.tables.sessionTitles} WHERE session_id = $1`,
      [id],
    );
    return res.rows[0]?.title;
  }

  async allSessionTitles(): Promise<Map<string, string>> {
    const res = await this.runner.query<{ session_id: string; title: string }>(
      `SELECT session_id, title FROM ${this.tables.sessionTitles}`,
    );
    const out = new Map<string, string>();
    for (const row of res.rows) {
      out.set(row.session_id, row.title);
    }
    return out;
  }

  async setSessionArchived(sessionId: string, archived: boolean, scope?: string): Promise<boolean> {
    const key = sessionArchiveKey(sessionId, scope);
    if (archived) {
      await this.runner.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, new Date().toISOString()],
      );
    } else {
      await this.runner.query(`DELETE FROM ${this.tables.journalSettings} WHERE key = $1`, [key]);
    }
    return archived;
  }

  async isSessionArchived(sessionId: string, scope?: string): Promise<boolean> {
    const res = await this.runner.query(
      `SELECT 1 FROM ${this.tables.journalSettings} WHERE key = $1`,
      [sessionArchiveKey(sessionId, scope)],
    );
    return res.rows.length > 0;
  }

  async archivedSessionIds(scope?: string): Promise<Set<string>> {
    const { prefix } = sessionArchiveKeyBounds(scope);
    const res = await this.runner.query<{ key: string }>(
      `SELECT key FROM ${this.tables.journalSettings} WHERE starts_with(key, $1)`,
      [prefix],
    );
    return mapArchivedSessionIds(res.rows, prefix);
  }
}
