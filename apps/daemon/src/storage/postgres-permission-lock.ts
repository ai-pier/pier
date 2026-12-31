import { setTimeout as delay } from 'node:timers/promises';
import { isPermissionModeWithinCeiling, PierError } from '@ai-pier/core';
import type { PgRunner } from './postgres.ts';
import { advisoryLockKey, type PostgresTableNames } from './postgres-schema.ts';
import type { PendingOperationSecurity, SessionPermissionLock, SqlExecutor } from './types.ts';

export const LEGACY_PERMISSION_LOCK_KEY_PREFIX = 'perm-lock:';
export const DEFERRED_PERMISSION_KEY_PREFIX = 'deferred-perm:';
export const DEFAULT_LEGACY_PERMISSION_LEASE_WAIT_MS = 15_000;

export interface DeferredPermissionRecord extends PendingOperationSecurity {
  readonly requestId: string;
  readonly sessionId: string;
  readonly lockAndIsolateSession?: string;
  readonly deferredAt: string;
}

export function deferredPermissionSettingKey(sessionId: string, requestId: string): string {
  return `${DEFERRED_PERMISSION_KEY_PREFIX}${encodeURIComponent(sessionId)}:${requestId}`;
}

export function deferredPermissionRangeBounds(sessionId: string): readonly [string, string] {
  const encoded = encodeURIComponent(sessionId);
  return [
    `${DEFERRED_PERMISSION_KEY_PREFIX}${encoded}:`,
    `${DEFERRED_PERMISSION_KEY_PREFIX}${encoded};`,
  ];
}

export function deferredPermissionAllBounds(): readonly [string, string] {
  return [DEFERRED_PERMISSION_KEY_PREFIX, 'deferred-perm;'];
}

export function parseDeferredPermissionRecord(raw: string): DeferredPermissionRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<DeferredPermissionRecord>;
    if (
      typeof parsed.requestId !== 'string' ||
      !parsed.requestId.trim() ||
      typeof parsed.sessionId !== 'string' ||
      !parsed.sessionId.trim()
    ) {
      return undefined;
    }
    const maxPermissionMode =
      typeof parsed.maxPermissionMode === 'string' && parsed.maxPermissionMode.trim()
        ? parsed.maxPermissionMode.trim()
        : undefined;
    const permissionMode =
      typeof parsed.permissionMode === 'string' && parsed.permissionMode.trim()
        ? parsed.permissionMode.trim()
        : undefined;
    const persistPermission = parsed.persistPermission === true ? true : undefined;
    const permissionRevision =
      typeof parsed.permissionRevision === 'number' && Number.isInteger(parsed.permissionRevision)
        ? parsed.permissionRevision
        : undefined;
    const lockAndIsolateSession =
      typeof parsed.lockAndIsolateSession === 'string' && parsed.lockAndIsolateSession.trim()
        ? parsed.lockAndIsolateSession.trim()
        : undefined;
    const deferredAt =
      typeof parsed.deferredAt === 'string' && parsed.deferredAt.trim()
        ? parsed.deferredAt.trim()
        : new Date().toISOString();
    return {
      requestId: parsed.requestId.trim(),
      sessionId: parsed.sessionId.trim(),
      ...(lockAndIsolateSession ? { lockAndIsolateSession } : {}),
      ...(maxPermissionMode ? { maxPermissionMode } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(persistPermission ? { persistPermission } : {}),
      ...(permissionRevision !== undefined ? { permissionRevision } : {}),
      deferredAt,
    };
  } catch (error) {
    console.warn('[ai-pier] Ignoring malformed deferred permission record:', error);
    return undefined;
  }
}

/**
 * Merge a committed permission lock with any persisted deferred ceilings for the same session,
 * always keeping the strictest ceiling so reads stay fail-closed even while a legacy Hub lease
 * temporarily blocks writing to `session_permission_locks`.
 */
export type PermissionLockUnionRow = {
  readonly kind: 'lock' | 'deferred';
  readonly session_id: string | null;
  readonly max_permission_mode: string | null;
  readonly locked_at: string | null;
  readonly deferred_value: string | null;
};

export function resolveSingleSessionLockFromUnionRows(
  sessionId: string,
  rows: readonly PermissionLockUnionRow[],
): SessionPermissionLock | undefined {
  let committed: SessionPermissionLock | undefined;
  const deferred: DeferredPermissionRecord[] = [];
  for (const row of rows) {
    if (row.kind === 'lock' && row.session_id && row.max_permission_mode && row.locked_at) {
      committed = {
        sessionId: row.session_id,
        maxPermissionMode: row.max_permission_mode,
        lockedAt: row.locked_at,
      };
    } else if (row.kind === 'deferred' && row.deferred_value) {
      const record = parseDeferredPermissionRecord(row.deferred_value);
      if (record) deferred.push(record);
    }
  }
  return deferred.length === 0
    ? committed
    : mergeStrictestPermissionLock(sessionId, committed, deferred);
}

export function resolveAllSessionLocksFromUnionRows(
  rows: readonly PermissionLockUnionRow[],
): Map<string, SessionPermissionLock> {
  const out = new Map<string, SessionPermissionLock>();
  const bySession = new Map<string, DeferredPermissionRecord[]>();
  for (const row of rows) {
    if (row.kind === 'lock' && row.session_id && row.max_permission_mode && row.locked_at) {
      out.set(row.session_id, {
        sessionId: row.session_id,
        maxPermissionMode: row.max_permission_mode,
        lockedAt: row.locked_at,
      });
    } else if (row.kind === 'deferred' && row.deferred_value) {
      const record = parseDeferredPermissionRecord(row.deferred_value);
      if (!record?.maxPermissionMode) continue;
      const list = bySession.get(record.sessionId) ?? [];
      list.push(record);
      bySession.set(record.sessionId, list);
    }
  }
  for (const [sid, records] of bySession) {
    const merged = mergeStrictestPermissionLock(sid, out.get(sid), records);
    if (merged) out.set(sid, merged);
  }
  return out;
}

export function mergeStrictestPermissionLock(
  sessionId: string,
  committed: SessionPermissionLock | undefined,
  deferred: readonly DeferredPermissionRecord[],
): SessionPermissionLock | undefined {
  let effective = committed;
  for (const record of deferred) {
    const candidate = record.maxPermissionMode?.trim();
    if (!candidate) continue;
    if (!effective) {
      effective = { sessionId, maxPermissionMode: candidate, lockedAt: record.deferredAt };
      continue;
    }
    if (
      candidate !== effective.maxPermissionMode &&
      isPermissionModeWithinCeiling(candidate, effective.maxPermissionMode)
    ) {
      effective = { sessionId, maxPermissionMode: candidate, lockedAt: record.deferredAt };
    }
  }
  return effective;
}

export interface LegacyPermissionLockLease {
  readonly owner: string;
  readonly expiresAt: number;
}

export function legacyPermissionLockSettingKey(sessionId: string): string {
  return LEGACY_PERMISSION_LOCK_KEY_PREFIX + sessionId;
}

export function sessionPermissionAdvisoryKey(schema: string, sessionId: string): string {
  return advisoryLockKey('ai-pier:session-permission', `${schema}\0${sessionId}`);
}

export function sessionPermissionWriteAdvisoryKey(schema: string, sessionId: string): string {
  return advisoryLockKey('ai-pier:session-permission-write', `${schema}\0${sessionId}`);
}

export function parseLegacyPermissionLockLease(raw: string): LegacyPermissionLockLease | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LegacyPermissionLockLease>;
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
    console.warn('[ai-pier] Ignoring malformed legacy session permission lock lease:', error);
    return undefined;
  }
}

export function isPostgresLockTimeoutError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '55P03'
  );
}

const permissionLockTimeoutBrand = Symbol('ai-pier.permission-lock-timeout');
const legacyPermissionLeaseTimeoutBrand = Symbol('ai-pier.legacy-permission-lease-timeout');

/** Typed 409 conflict distinguishing PostgreSQL 55P03 lock timeouts from app-level 409 conflicts. */
export class PermissionLockTimeoutError extends PierError {
  readonly [permissionLockTimeoutBrand] = true;

  // PierError defines a custom Symbol.hasInstance; override so unrelated PierErrors never match.
  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      value instanceof Error &&
      (value as PermissionLockTimeoutError)[permissionLockTimeoutBrand] === true
    );
  }

  constructor() {
    super('permission_conflict', '该会话的权限模式正在被其他请求更新，请稍后重试。', 409);
    this.name = 'PermissionLockTimeoutError';
  }
}

export function isPermissionLockContentionError(error: unknown): boolean {
  return (
    error instanceof LegacyPermissionLeaseTimeoutError ||
    error instanceof PermissionLockTimeoutError
  );
}

/**
 * Typed 409 conflict raised when `runTransactionWithLegacyLeaseRetry` exhausts its wait budget
 * because an unexpired legacy Hub `perm-lock:<sessionId>` lease remained active.
 * Callers such as `reconcileOperation` (for already-completed runtime receipts) can catch this
 * specifically to commit the irreversible send receipt while deferring permission writes.
 */
export class LegacyPermissionLeaseTimeoutError extends PierError {
  readonly [legacyPermissionLeaseTimeoutBrand] = true;
  readonly sessionId: string;

  // PierError defines a custom Symbol.hasInstance; override so unrelated PierErrors never match.
  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      value instanceof Error &&
      (value as LegacyPermissionLeaseTimeoutError)[legacyPermissionLeaseTimeoutBrand] === true
    );
  }

  constructor(sessionId: string) {
    super('permission_conflict', '该会话的权限模式正在被其他请求更新，请稍后重试。', 409);
    this.name = 'LegacyPermissionLeaseTimeoutError';
    this.sessionId = sessionId;
  }
}

/**
 * Internal retry sentinel thrown inside a PostgreSQL transaction when an unexpired legacy Hub
 * `perm-lock:<sessionId>` lease row is observed. Throwing forces the enclosing transaction to
 * `ROLLBACK` completely (undoing prior writes and releasing `pg_advisory_xact_lock`) so the
 * legacy Hub can renew or release its lease without deadlocking.
 */
export class LegacyPermissionLeaseBusyError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Legacy session permission lease active for ${sessionId}`);
    this.name = 'LegacyPermissionLeaseBusyError';
    this.sessionId = sessionId;
  }
}

/**
 * Inside an open transaction, acquire per-session advisory locks in strict order
 * (`session-permission` -> `session-permission-write`) while enforcing legacy Hub
 * `perm-lock:<sessionId>` lease isolation.
 *
 * - If an unexpired legacy lease exists, throws `LegacyPermissionLeaseBusyError` immediately
 *   so the caller's transaction rolls back and releases `session-permission`.
 * - If an expired or malformed legacy lease row exists, cleans it up before acquiring the
 *   write advisory lock.
 */
export async function acquireLegacyIsolatedPermissionLockInTx(
  tx: SqlExecutor,
  tables: PostgresTableNames,
  sessionId: string,
): Promise<void> {
  const permKey = sessionPermissionAdvisoryKey(tables.schema, sessionId);
  const writeKey = sessionPermissionWriteAdvisoryKey(tables.schema, sessionId);
  const settingKey = legacyPermissionLockSettingKey(sessionId);
  try {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [permKey]);
    const existing = await tx.query<{ value: string }>(
      `SELECT value FROM ${tables.journalSettings} WHERE key = $1 FOR UPDATE`,
      [settingKey],
    );
    const raw = existing.rows[0]?.value;
    if (raw !== undefined) {
      const lease = parseLegacyPermissionLockLease(raw);
      if (lease && lease.expiresAt > Date.now()) {
        throw new LegacyPermissionLeaseBusyError(sessionId);
      }
      await tx.query(`DELETE FROM ${tables.journalSettings} WHERE key = $1`, [settingKey]);
    }
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [writeKey]);
  } catch (error) {
    if (isPostgresLockTimeoutError(error)) {
      throw new PermissionLockTimeoutError();
    }
    throw error;
  }
}

/**
 * Execute a PostgreSQL transaction that may write session permission state, automatically
 * rolling back and backing off outside the transaction whenever `acquireLegacyIsolatedPermissionLockInTx`
 * detects an active legacy `perm-lock:<sessionId>` lease.
 */
export async function runTransactionWithLegacyLeaseRetry<T>(
  runner: PgRunner,
  fn: (tx: SqlExecutor) => Promise<T>,
  waitTimeoutMs?: number,
): Promise<T> {
  const hasExplicitWait =
    waitTimeoutMs !== undefined && Number.isFinite(waitTimeoutMs) && waitTimeoutMs >= 0;
  const effectiveWaitMs = hasExplicitWait
    ? Math.ceil(waitTimeoutMs)
    : DEFAULT_LEGACY_PERMISSION_LEASE_WAIT_MS;
  const deadline = Date.now() + effectiveWaitMs;
  let pollMs = 15;
  let attempted = false;
  let lastBusySessionId: string | undefined;

  while (true) {
    const remainingBeforeAttempt = deadline - Date.now();
    if (attempted && hasExplicitWait && remainingBeforeAttempt <= 0) {
      throw lastBusySessionId
        ? new LegacyPermissionLeaseTimeoutError(lastBusySessionId)
        : new PermissionLockTimeoutError();
    }
    attempted = true;

    try {
      return await runner.transaction(async (tx) => {
        if (hasExplicitWait) {
          await tx.query('SELECT set_config($1, $2, true)', [
            'lock_timeout',
            `${Math.max(1, Math.ceil(remainingBeforeAttempt))}ms`,
          ]);
        }
        try {
          return await fn(tx);
        } catch (error) {
          if (isPostgresLockTimeoutError(error) || error instanceof PermissionLockTimeoutError) {
            throw lastBusySessionId
              ? new LegacyPermissionLeaseTimeoutError(lastBusySessionId)
              : new PermissionLockTimeoutError();
          }
          throw error;
        }
      });
    } catch (error) {
      if (!(error instanceof LegacyPermissionLeaseBusyError)) {
        throw error;
      }
      lastBusySessionId = error.sessionId;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new LegacyPermissionLeaseTimeoutError(error.sessionId);
      }
      await delay(Math.min(pollMs, remaining));
      pollMs = Math.min(50, Math.round(pollMs * 1.5));
    }
  }
}

/**
 * Acquire per-session advisory locks in strict order (`session-permission` ->
 * `session-permission-write`) inside one transaction while isolating against any
 * unexpired legacy Hub `perm-lock:<sessionId>` lease row in `journal_settings`.
 */
export async function runWithLegacyLeaseIsolation<T>(
  runner: PgRunner,
  tables: PostgresTableNames,
  sessionId: string,
  fn: (tx: SqlExecutor) => Promise<T>,
  waitTimeoutMs?: number,
): Promise<T> {
  const hasExplicitWait =
    waitTimeoutMs !== undefined && Number.isFinite(waitTimeoutMs) && waitTimeoutMs >= 0;
  return runTransactionWithLegacyLeaseRetry(
    runner,
    async (tx) => {
      await acquireLegacyIsolatedPermissionLockInTx(tx, tables, sessionId);
      if (hasExplicitWait) {
        await tx.query('SELECT set_config($1, $2, true)', ['lock_timeout', '0']);
      }
      return fn(tx);
    },
    waitTimeoutMs,
  );
}
