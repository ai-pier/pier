import { AsyncLocalStorage } from 'node:async_hooks';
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
import {
  expectedPermissionRevision,
  pendingPermissionOptions,
  permissionRevision,
} from './permission-revision.ts';
import { PostgresJournalAccess } from './postgres-journal-access.ts';
import {
  acquireLegacyIsolatedPermissionLockInTx,
  deferredPermissionAllBounds,
  deferredPermissionRangeBounds,
  isPermissionLockContentionError,
  mergeStrictestPermissionLock,
  parseDeferredPermissionRecord,
  runWithLegacyLeaseIsolation,
  type DeferredPermissionRecord,
} from './postgres-permission-lock.ts';
import { runWithActivePgTransaction } from './postgres-tx-context.ts';
import type {
  PendingOperationSecurity,
  RememberPermissionOptions,
  SessionIsolationMetadata,
  SessionPermissionLock,
  SessionPermissionLockContext,
  SessionPermissionLockOptions,
  SessionPermissionPreference,
  SetSessionIsolationInput,
  SqlExecutor,
} from './types.ts';

interface ActivePermissionTransaction {
  tx: SqlExecutor;
  sessionId: string;
  ctx: SessionPermissionLockContext;
}

export abstract class PostgresJournalSessions extends PostgresJournalAccess {
  private readonly permissionTx = new AsyncLocalStorage<ActivePermissionTransaction>();

  private activePermissionTx(sessionId: string): ActivePermissionTransaction | undefined {
    const active = this.permissionTx.getStore();
    return active && active.sessionId === sessionId ? active : undefined;
  }

  private async lockSessionPermissionWriteOrder(tx: SqlExecutor, id: string): Promise<void> {
    await acquireLegacyIsolatedPermissionLockInTx(tx, this.tables, id);
  }

  private async readDeferredSessionPermissions(
    executor: SqlExecutor,
    sessionId: string,
    forUpdate = false,
  ): Promise<Array<{ key: string; record: DeferredPermissionRecord }>> {
    const [start, end] = deferredPermissionRangeBounds(sessionId);
    const sql = forUpdate
      ? `SELECT key, value FROM ${this.tables.journalSettings} WHERE key >= $1 AND key < $2 ORDER BY key ASC FOR UPDATE`
      : `SELECT key, value FROM ${this.tables.journalSettings} WHERE key >= $1 AND key < $2 ORDER BY key ASC`;
    const res = await executor.query<{ key: string; value: string }>(sql, [start, end]);
    const out: Array<{ key: string; record: DeferredPermissionRecord }> = [];
    for (const row of res.rows) {
      const record = parseDeferredPermissionRecord(row.value);
      if (record) out.push({ key: row.key, record });
    }
    return out;
  }

  protected async drainDeferredSessionPermissionsInTx(
    tx: SqlExecutor,
    sessionId: string,
  ): Promise<void> {
    const id = sessionId.trim();
    if (!id) return;
    const rows = await this.readDeferredSessionPermissions(tx, id, true);
    if (rows.length === 0) return;
    for (const { key, record } of rows) {
      await tx.query(`DELETE FROM ${this.tables.journalSettings} WHERE key = $1`, [key]);
      await tx.query(`DELETE FROM ${this.tables.journalSettings} WHERE key = $1`, [
        'op-meta:' + record.requestId,
      ]);
      if (record.maxPermissionMode) {
        const currentLock = await tx.query<{ max_permission_mode: string }>(
          `SELECT max_permission_mode FROM ${this.tables.sessionPermissionLocks} WHERE session_id = $1 FOR UPDATE`,
          [id],
        );
        const existingMode = currentLock.rows[0]?.max_permission_mode;
        if (
          !existingMode ||
          isPermissionModeWithinCeiling(record.maxPermissionMode, existingMode)
        ) {
          await this.lockPermission(tx, id, record.maxPermissionMode);
        }
      }
      if (record.permissionMode && record.persistPermission === true) {
        await this.rememberPermission(
          tx,
          id,
          record.permissionMode,
          pendingPermissionOptions(record),
        );
      }
    }
  }

  private async tryDrainDeferredPermissionsNonBlocking(sessionId: string): Promise<void> {
    const pending = await this.readDeferredSessionPermissions(this.runner, sessionId, false);
    if (pending.length === 0) return;
    try {
      await runWithLegacyLeaseIsolation(
        this.runner,
        this.tables,
        sessionId,
        (tx) => this.drainDeferredSessionPermissionsInTx(tx, sessionId),
        0,
      );
    } catch (error) {
      if (!isPermissionLockContentionError(error)) throw error;
    }
  }

  protected async applyPendingSessionSecurityInTx(
    tx: SqlExecutor,
    requestId: string,
    meta: PendingOperationSecurity,
    target: { lockAndIsolateSession?: string; permissionSession: string },
    queueSessionCreated: boolean,
  ): Promise<boolean> {
    if (target.lockAndIsolateSession && meta.maxPermissionMode)
      await this.lockPermission(tx, target.lockAndIsolateSession, meta.maxPermissionMode);
    if (meta.permissionMode && meta.persistPermission === true)
      await this.rememberPermission(
        tx,
        target.permissionSession,
        meta.permissionMode,
        pendingPermissionOptions(meta),
      );
    if (target.lockAndIsolateSession && meta.isolation)
      await this.setSessionIsolation(target.lockAndIsolateSession, meta.isolation, tx);
    if (queueSessionCreated && target.lockAndIsolateSession && meta.sessionCreated) {
      await tx.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [
          'op-created:' + requestId,
          JSON.stringify({ ...meta.sessionCreated, sessionId: target.lockAndIsolateSession }),
        ],
      );
      return true;
    }
    return false;
  }

  async rememberSessionPermissionMode(
    sessionId: string,
    mode: string,
    options?: RememberPermissionOptions,
  ): Promise<boolean> {
    const id = sessionId.trim();
    if (!id || !mode.trim()) return false;
    const active = this.activePermissionTx(id);
    if (active) {
      return this.rememberPermission(active.tx, sessionId, mode, options);
    }
    return runWithLegacyLeaseIsolation(
      this.runner,
      this.tables,
      id,
      async (tx) => {
        await this.drainDeferredSessionPermissionsInTx(tx, id);
        return this.rememberPermission(tx, sessionId, mode, options);
      },
      options?.waitTimeoutMs,
    );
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
    await this.lockSessionPermissionWriteOrder(tx, id);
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
      const updated = await tx.query<{ revision: unknown }>(
        `UPDATE ${this.tables.sessionPermissions}
            SET permission_mode = $2, updated_at = $3, revision = $4
          WHERE session_id = $1 AND revision = $5
         RETURNING revision`,
        [id, permissionMode, now, permissionRevision(revision + 1), revision],
      );
      return updated.rows.length > 0;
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
    const active = this.activePermissionTx(id);
    if (!active) await this.tryDrainDeferredPermissionsNonBlocking(id);
    const executor = active?.tx ?? this.runner;
    const sql = active
      ? `SELECT permission_mode, revision FROM ${this.tables.sessionPermissions} WHERE session_id = $1 FOR UPDATE`
      : `SELECT permission_mode, revision FROM ${this.tables.sessionPermissions} WHERE session_id = $1`;
    const res = await executor.query<{ permission_mode: string; revision: unknown }>(sql, [id]);
    const row = res.rows[0];
    if (!row) return { revision: 0 };
    return { mode: row.permission_mode, revision: permissionRevision(row.revision) };
  }

  /**
   * Serialize per-session live permission switches across Hub instances sharing PostgreSQL
   * inside a single transaction holding `pg_advisory_xact_lock`. The lock stays held at the
   * PostgreSQL engine level until `COMMIT`, `ROLLBACK`, or connection drop — eliminating
   * TTL lease expiration split-brain windows while reusing the transaction connection via
   * `AsyncLocalStorage` (safe on `max: 1` pools and embedded PGlite `SingleExecutorPgRunner`).
   */
  async withSessionPermissionLock<T>(
    sessionId: string,
    fn: (ctx: SessionPermissionLockContext) => Promise<T>,
    options?: SessionPermissionLockOptions,
  ): Promise<T> {
    const id = sessionId.trim();
    if (!id) {
      return fn({ assertLockHeld: async () => {} });
    }
    const existing = this.activePermissionTx(id);
    if (existing) {
      return fn(existing.ctx);
    }
    return runWithLegacyLeaseIsolation(
      this.runner,
      this.tables,
      id,
      async (tx) => {
        let txAlive = true;
        const ctx: SessionPermissionLockContext = {
          assertLockHeld: async () => {
            if (!txAlive) {
              throw new PierError(
                'permission_conflict',
                '该会话的权限锁事务已中止，请刷新后重试。',
                409,
              );
            }
            try {
              const probe = await tx.query<{ ok: number }>('SELECT 1 AS ok');
              if (probe.rows.length === 0) {
                txAlive = false;
                throw new PierError(
                  'permission_conflict',
                  '该会话的权限锁事务已断开，请刷新后重试。',
                  409,
                );
              }
            } catch (error) {
              txAlive = false;
              if (error instanceof PierError) throw error;
              throw new PierError(
                'permission_conflict',
                '该会话的权限锁事务连接已断开，请刷新后重试。',
                409,
              );
            }
          },
        };
        try {
          await this.drainDeferredSessionPermissionsInTx(tx, id);
          return await runWithActivePgTransaction(
            this.runner,
            tx,
            () => txAlive,
            () => this.permissionTx.run({ tx, sessionId: id, ctx }, () => fn(ctx)),
          );
        } finally {
          txAlive = false;
        }
      },
      options?.waitTimeoutMs,
    );
  }

  async lockSessionPermissionMode(
    sessionId: string,
    maxPermissionMode: string,
    options?: SessionPermissionLockOptions,
  ): Promise<SessionPermissionLock> {
    const { id } = validatePermissionLockInput(sessionId, maxPermissionMode);
    const active = this.activePermissionTx(id);
    if (active) {
      return this.lockPermission(active.tx, sessionId, maxPermissionMode);
    }
    return runWithLegacyLeaseIsolation(
      this.runner,
      this.tables,
      id,
      async (tx) => {
        await this.drainDeferredSessionPermissionsInTx(tx, id);
        return this.lockPermission(tx, sessionId, maxPermissionMode);
      },
      options?.waitTimeoutMs,
    );
  }

  protected async lockPermission(tx: SqlExecutor, sessionId: string, maxPermissionMode: string) {
    const { id, mode } = validatePermissionLockInput(sessionId, maxPermissionMode);
    await this.lockSessionPermissionWriteOrder(tx, id);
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
    const active = this.activePermissionTx(id);
    if (!active) await this.tryDrainDeferredPermissionsNonBlocking(id);
    const executor = active?.tx ?? this.runner;
    const sql = active
      ? `SELECT session_id, max_permission_mode, locked_at
           FROM ${this.tables.sessionPermissionLocks}
          WHERE session_id = $1
          FOR SHARE`
      : `SELECT session_id, max_permission_mode, locked_at
           FROM ${this.tables.sessionPermissionLocks}
          WHERE session_id = $1`;
    const res = await executor.query<{
      session_id: string;
      max_permission_mode: string;
      locked_at: string;
    }>(sql, [id]);
    const row = res.rows[0];
    const committed = row
      ? {
          sessionId: row.session_id,
          maxPermissionMode: row.max_permission_mode,
          lockedAt: row.locked_at,
        }
      : undefined;
    const deferred = await this.readDeferredSessionPermissions(executor, id, false);
    if (deferred.length === 0) return committed;
    return mergeStrictestPermissionLock(
      id,
      committed,
      deferred.map((entry) => entry.record),
    );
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
    const [start, end] = deferredPermissionAllBounds();
    const deferredRes = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.journalSettings} WHERE key >= $1 AND key < $2 ORDER BY key ASC`,
      [start, end],
    );
    const bySession = new Map<string, DeferredPermissionRecord[]>();
    for (const row of deferredRes.rows) {
      const record = parseDeferredPermissionRecord(row.value);
      if (!record?.maxPermissionMode) continue;
      const list = bySession.get(record.sessionId) ?? [];
      list.push(record);
      bySession.set(record.sessionId, list);
    }
    for (const [sid, records] of bySession) {
      const merged = mergeStrictestPermissionLock(sid, out.get(sid), records);
      if (merged) out.set(sid, merged);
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
