import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isPermissionModeWithinCeiling, PierError } from '@ai-pier/core';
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
import { expectedPermissionRevision, permissionRevision } from './permission-revision.ts';
import { PostgresJournalAccess } from './postgres-journal-access.ts';
import { advisoryLockKey } from './postgres-schema.ts';
import type {
  RememberPermissionOptions,
  SessionIsolationMetadata,
  SessionPermissionLock,
  SessionPermissionLockOptions,
  SessionPermissionPreference,
  SetSessionIsolationInput,
  SqlExecutor,
} from './types.ts';

const PERMISSION_LOCK_KEY_PREFIX = 'perm-lock:';
const DEFAULT_PERMISSION_LOCK_LEASE_MS = 15_000;
const DEFAULT_PERMISSION_LOCK_WAIT_MS = 15_000;

interface PermissionLockLease {
  owner: string;
  expiresAt: number;
}

function parsePermissionLockLease(raw: string): PermissionLockLease | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<PermissionLockLease>;
    if (
      typeof parsed.owner === 'string' &&
      parsed.owner.length > 0 &&
      typeof parsed.expiresAt === 'number' &&
      Number.isFinite(parsed.expiresAt)
    ) {
      return { owner: parsed.owner, expiresAt: parsed.expiresAt };
    }
    return undefined;
  } catch (error) {
    console.warn('[ai-pier] Ignoring malformed session permission lock lease:', error);
    return undefined;
  }
}

export abstract class PostgresJournalSessions extends PostgresJournalAccess {
  async rememberSessionPermissionMode(
    sessionId: string,
    mode: string,
    options?: RememberPermissionOptions,
  ): Promise<boolean> {
    return this.runner.transaction((tx) => this.rememberPermission(tx, sessionId, mode, options));
  }

  protected async rememberPermission(
    tx: SqlExecutor,
    sessionId: string,
    mode: string,
    options?: RememberPermissionOptions,
  ): Promise<boolean> {
    const expected = expectedPermissionRevision(options);
    const id = sessionId.trim();
    const permissionMode = mode.trim();
    if (!id || !permissionMode) return false;
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [
      advisoryLockKey('ai-pier:session-permission-write', `${this.tables.schema}\0${id}`),
    ]);
    const lockRes = await tx.query<{ max_permission_mode: string }>(
      `SELECT max_permission_mode FROM ${this.tables.sessionPermissionLocks} WHERE session_id = $1 FOR SHARE`,
      [id],
    );
    const lock = lockRes.rows[0];
    if (lock && !isPermissionModeWithinCeiling(permissionMode, lock.max_permission_mode)) {
      return false;
    }
    // Serialize the comparison and increment, including writes made while tightening a lock.
    const current = await tx.query<{ revision: unknown }>(
      `SELECT revision FROM ${this.tables.sessionPermissions} WHERE session_id = $1 FOR UPDATE`,
      [id],
    );
    const row = current.rows[0];
    const revision = row ? permissionRevision(row.revision) : 0;
    if (expected !== undefined && expected !== revision) return false;

    const now = new Date().toISOString();
    if (row) {
      await tx.query(
        `UPDATE ${this.tables.sessionPermissions}
            SET permission_mode = $2, updated_at = $3, revision = $4
          WHERE session_id = $1`,
        [id, permissionMode, now, permissionRevision(revision + 1)],
      );
      return true;
    }
    // A missing row cannot be locked. Only an unconditional write may replace a racing insert.
    const inserted = await tx.query<{ revision: unknown }>(
      `INSERT INTO ${this.tables.sessionPermissions} (session_id, permission_mode, updated_at, revision)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (session_id) DO UPDATE
         SET permission_mode = EXCLUDED.permission_mode,
             updated_at = EXCLUDED.updated_at,
             revision = ${this.tables.sessionPermissions}.revision + 1
         WHERE $4::boolean
       RETURNING revision`,
      [id, permissionMode, now, expected === undefined],
    );
    const written = inserted.rows[0];
    if (!written) return false;
    if (permissionRevision(written.revision) === 0)
      throw new RangeError('Invalid session permission revision after increment');
    return true;
  }

  async sessionPermissionMode(sessionId: string): Promise<string | undefined> {
    return (await this.sessionPermissionPreference(sessionId)).mode;
  }

  async sessionPermissionPreference(sessionId: string): Promise<SessionPermissionPreference> {
    const id = sessionId.trim();
    if (!id) return { revision: 0 };
    const res = await this.runner.query<{ permission_mode: string; revision: unknown }>(
      `SELECT permission_mode, revision FROM ${this.tables.sessionPermissions} WHERE session_id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) return { revision: 0 };
    return { mode: row.permission_mode, revision: permissionRevision(row.revision) };
  }

  private async tryAcquireSessionPermissionLock(
    settingKey: string,
    advisoryKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    return this.runner.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [advisoryKey]);
      const existing = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1 FOR UPDATE`,
        [settingKey],
      );
      const now = Date.now();
      const raw = existing.rows[0]?.value;
      if (raw) {
        const lease = parsePermissionLockLease(raw);
        if (lease && lease.owner !== owner && lease.expiresAt > now) {
          return false;
        }
      }
      const nextValue = JSON.stringify({ owner, expiresAt: now + leaseMs });
      await tx.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [settingKey, nextValue],
      );
      return true;
    });
  }

  private async renewSessionPermissionLock(
    settingKey: string,
    advisoryKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    return this.runner.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [advisoryKey]);
      const existing = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1 FOR UPDATE`,
        [settingKey],
      );
      const raw = existing.rows[0]?.value;
      const lease = raw ? parsePermissionLockLease(raw) : undefined;
      if (!lease || lease.owner !== owner) return false;
      const nextValue = JSON.stringify({ owner, expiresAt: Date.now() + leaseMs });
      await tx.query(`UPDATE ${this.tables.journalSettings} SET value = $2 WHERE key = $1`, [
        settingKey,
        nextValue,
      ]);
      return true;
    });
  }

  private async releaseSessionPermissionLock(
    settingKey: string,
    advisoryKey: string,
    owner: string,
  ): Promise<void> {
    await this.runner.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [advisoryKey]);
      const existing = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1 FOR UPDATE`,
        [settingKey],
      );
      const raw = existing.rows[0]?.value;
      const lease = raw ? parsePermissionLockLease(raw) : undefined;
      if (!lease || lease.owner !== owner) return;
      await tx.query(`DELETE FROM ${this.tables.journalSettings} WHERE key = $1`, [settingKey]);
    });
  }

  /**
   * Serialize per-session live permission switches across Hub instances sharing PostgreSQL.
   * Short transaction-scoped advisory locks protect atomic lease acquisition/renewal/release
   * without holding a pool connection across the runtime RPC (safe even on `max: 1` pools
   * and embedded PGlite multi-pool test setups).
   */
  async withSessionPermissionLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
    options?: SessionPermissionLockOptions,
  ): Promise<T> {
    const id = sessionId.trim();
    if (!id) return fn();
    const leaseMs = options?.leaseMs ?? DEFAULT_PERMISSION_LOCK_LEASE_MS;
    const waitTimeoutMs = options?.waitTimeoutMs ?? DEFAULT_PERMISSION_LOCK_WAIT_MS;
    const settingKey = PERMISSION_LOCK_KEY_PREFIX + id;
    const advisoryKey = advisoryLockKey(
      'ai-pier:session-permission',
      `${this.tables.schema}\0${id}`,
    );
    const owner = randomUUID();
    const deadline = Date.now() + waitTimeoutMs;
    let pollMs = 15;

    while (true) {
      const acquired = await this.tryAcquireSessionPermissionLock(
        settingKey,
        advisoryKey,
        owner,
        leaseMs,
      );
      if (acquired) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new PierError(
          'permission_conflict',
          '该会话的权限模式正在被其他请求更新，请稍后重试。',
          409,
        );
      }
      await delay(Math.min(pollMs, remaining));
      pollMs = Math.min(50, Math.round(pollMs * 1.5));
    }

    const renewIntervalMs = Math.max(50, Math.floor(leaseMs / 3));
    let stopped = false;
    let renewTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRenew = () => {
      if (stopped) return;
      renewTimer = setTimeout(() => {
        void (async () => {
          try {
            const stillOwned = await this.renewSessionPermissionLock(
              settingKey,
              advisoryKey,
              owner,
              leaseMs,
            );
            if (!stillOwned || stopped) {
              stopped = true;
              return;
            }
          } catch (error) {
            stopped = true;
            console.warn('[ai-pier] Failed to renew session permission lock lease:', error);
            return;
          }
          scheduleRenew();
        })();
      }, renewIntervalMs);
      if (typeof renewTimer.unref === 'function') renewTimer.unref();
    };
    scheduleRenew();

    try {
      return await fn();
    } finally {
      stopped = true;
      if (renewTimer) clearTimeout(renewTimer);
      try {
        await this.releaseSessionPermissionLock(settingKey, advisoryKey, owner);
      } catch (error) {
        console.warn('[ai-pier] Failed to release session permission lock lease:', error);
      }
    }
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
    await this.rememberPermission(tx, id, mode);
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
