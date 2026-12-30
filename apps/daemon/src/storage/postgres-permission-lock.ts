import { setTimeout as delay } from 'node:timers/promises';
import { PierError } from '@ai-pier/core';
import type { PgRunner } from './postgres.ts';
import { advisoryLockKey, type PostgresTableNames } from './postgres-schema.ts';
import type { SqlExecutor } from './types.ts';

export const LEGACY_PERMISSION_LOCK_KEY_PREFIX = 'perm-lock:';
export const DEFAULT_LEGACY_PERMISSION_LEASE_WAIT_MS = 15_000;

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

function permissionConflictError(): PierError {
  return new PierError(
    'permission_conflict',
    '该会话的权限模式正在被其他请求更新，请稍后重试。',
    409,
  );
}

type LeaseGuardedOutcome<T> =
  | { readonly acquired: true; readonly value: T }
  | { readonly acquired: false };

/**
 * Acquire per-session advisory locks in strict order (`session-permission` ->
 * `session-permission-write`) inside one transaction while isolating against any
 * unexpired legacy Hub `perm-lock:<sessionId>` lease row in `journal_settings`.
 *
 * When an unexpired legacy lease exists, this exits the transaction immediately without
 * writes so `pg_advisory_xact_lock('ai-pier:session-permission')` is released (preventing
 * deadlocks when the legacy Hub renews or releases its lease), then backs off outside the
 * transaction until the lease releases/expires or `waitTimeoutMs` elapses (throwing 409).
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
  const effectiveWaitMs = hasExplicitWait
    ? Math.ceil(waitTimeoutMs)
    : DEFAULT_LEGACY_PERMISSION_LEASE_WAIT_MS;
  const deadline = Date.now() + effectiveWaitMs;
  const permKey = sessionPermissionAdvisoryKey(tables.schema, sessionId);
  const writeKey = sessionPermissionWriteAdvisoryKey(tables.schema, sessionId);
  const settingKey = legacyPermissionLockSettingKey(sessionId);
  let pollMs = 15;
  let attempted = false;

  while (true) {
    const remainingBeforeAttempt = deadline - Date.now();
    if (attempted && hasExplicitWait && remainingBeforeAttempt <= 0) {
      throw permissionConflictError();
    }
    attempted = true;

    const outcome = await runner.transaction<LeaseGuardedOutcome<T>>(async (tx) => {
      if (hasExplicitWait) {
        await tx.query('SELECT set_config($1, $2, true)', [
          'lock_timeout',
          `${Math.max(1, Math.ceil(remainingBeforeAttempt))}ms`,
        ]);
      }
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
            // Release `permKey` immediately so the legacy Hub can renew/release its lease.
            return { acquired: false };
          }
          await tx.query(`DELETE FROM ${tables.journalSettings} WHERE key = $1`, [settingKey]);
        }
        await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [writeKey]);
      } catch (error) {
        if (isPostgresLockTimeoutError(error)) {
          throw permissionConflictError();
        }
        throw error;
      }
      if (hasExplicitWait) {
        await tx.query('SELECT set_config($1, $2, true)', ['lock_timeout', '0']);
      }
      const value = await fn(tx);
      return { acquired: true, value };
    });

    if (outcome.acquired) {
      return outcome.value;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw permissionConflictError();
    }
    await delay(Math.min(pollMs, remaining));
    pollMs = Math.min(50, Math.round(pollMs * 1.5));
  }
}
