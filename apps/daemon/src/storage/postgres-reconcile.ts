import type { Operation } from '@ai-pier/core';
import type { SessionCredentialRecord, SessionMcpCredentials } from './session-mcp-credentials.ts';
import type { PgRunner } from './postgres.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import {
  deferredPermissionSettingKey,
  isPermissionLockContentionError,
  LegacyPermissionLeaseTimeoutError,
  runTransactionWithLegacyLeaseRetry,
  type DeferredPermissionRecord,
} from './postgres-permission-lock.ts';
import { parsePendingSecurity } from './permission-revision.ts';
import type {
  OperationOutcome,
  PendingOperationSecurity,
  SetSessionIsolationInput,
  SqlExecutor,
} from './types.ts';

export interface ReconciledOperationSettlement {
  readonly changed: true;
  readonly credential?: SessionCredentialRecord;
  readonly queuedCreated: boolean;
  readonly reconciled: {
    sessionId: string;
    kind: Operation['kind'];
    humanSend?: PendingOperationSecurity['humanSend'];
  };
}

export type ReconcilePostgresOutcome = { readonly changed: false } | ReconciledOperationSettlement;

export interface ReconcilePostgresDeps {
  readonly runner: PgRunner;
  readonly tables: PostgresTableNames;
  readonly sessionCredentials: SessionMcpCredentials;
  applyPendingSessionSecurityInTx(
    tx: SqlExecutor,
    requestId: string,
    meta: PendingOperationSecurity,
    target: { lockAndIsolateSession?: string; permissionSession: string },
    queueSessionCreated: boolean,
  ): Promise<boolean>;
  setSessionIsolation(
    sessionId: string,
    input: SetSessionIsolationInput,
    executor: SqlExecutor,
  ): Promise<unknown>;
}

/**
 * Strip already-committed non-permission metadata (`sessionCreated`, `humanSend`, `isolation`)
 * so a deferred `op-meta:<requestId>` row only retains pending permission mutations for later
 * replay via `applyPendingOperationSecurity` without emitting duplicate events.
 */
export function extractDeferredPermissionSecurity(
  meta: PendingOperationSecurity,
  hasResolvedSession: boolean,
): PendingOperationSecurity | undefined {
  const deferred: PendingOperationSecurity = {
    ...(hasResolvedSession && meta.maxPermissionMode
      ? { maxPermissionMode: meta.maxPermissionMode }
      : {}),
    ...(meta.permissionMode && meta.persistPermission === true
      ? {
          permissionMode: meta.permissionMode,
          persistPermission: true,
          ...('permissionRevision' in meta ? { permissionRevision: meta.permissionRevision } : {}),
        }
      : {}),
  };
  return Object.keys(deferred).length > 0 ? deferred : undefined;
}

async function settleCompletedDeferringPermissions(
  deps: ReconcilePostgresDeps,
  requestId: string,
  outcome: Extract<OperationOutcome, { state: 'completed' }>,
): Promise<
  { readonly changed: false } | (ReconciledOperationSettlement & { readonly deferred: boolean })
> {
  return deps.runner.transaction(async (tx) => {
    const send = await tx.query<{ session: string; kind: Operation['kind'] }>(
      `UPDATE ${deps.tables.sends} SET state = 'completed', result = $1
       WHERE id = $2 AND state IN ('submitted', 'unknown') AND state <> 'completed'
       RETURNING session, kind`,
      [JSON.stringify(outcome.receipt), requestId],
    );
    if (!send.rows.length) return { changed: false as const };
    const reconciled: ReconciledOperationSettlement['reconciled'] = {
      sessionId: send.rows[0].session,
      kind: send.rows[0].kind,
    };
    const session = outcome.receipt.sessionId;
    const credential = deps.sessionCredentials.settlement(requestId, session);
    if (credential) {
      await tx.query(`UPDATE ${deps.tables.journalSettings} SET value = $1 WHERE key = $2`, [
        JSON.stringify(credential),
        'mcp-session:' + requestId,
      ]);
    }
    const metaKey = 'op-meta:' + requestId;
    const pending = await tx.query<{ value: string }>(
      `SELECT value FROM ${deps.tables.journalSettings} WHERE key = $1 FOR UPDATE`,
      [metaKey],
    );
    let queuedCreated = false;
    let deferred = false;
    if (pending.rows.length) {
      const meta = parsePendingSecurity(pending.rows[0].value);
      reconciled.humanSend = meta.humanSend;
      if (session && meta.isolation) {
        await deps.setSessionIsolation(session, meta.isolation, tx);
      }
      if (session && meta.sessionCreated) {
        await tx.query(
          `INSERT INTO ${deps.tables.journalSettings} (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [
            'op-created:' + requestId,
            JSON.stringify({ ...meta.sessionCreated, sessionId: session }),
          ],
        );
        queuedCreated = true;
      }
      const remainingPermissions = extractDeferredPermissionSecurity(meta, Boolean(session));
      if (remainingPermissions) {
        await tx.query(`UPDATE ${deps.tables.journalSettings} SET value = $1 WHERE key = $2`, [
          JSON.stringify(remainingPermissions),
          metaKey,
        ]);
        const targetSession = (session ?? send.rows[0].session).trim();
        if (targetSession) {
          const deferredRecord: DeferredPermissionRecord = {
            requestId,
            sessionId: targetSession,
            ...(session ? { lockAndIsolateSession: session } : {}),
            ...remainingPermissions,
            deferredAt: new Date().toISOString(),
          };
          await tx.query(
            `INSERT INTO ${deps.tables.journalSettings} (key, value) VALUES ($1, $2)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [
              deferredPermissionSettingKey(targetSession, requestId),
              JSON.stringify(deferredRecord),
            ],
          );
        }
        deferred = true;
      } else {
        await tx.query(`DELETE FROM ${deps.tables.journalSettings} WHERE key = $1`, [metaKey]);
      }
    }
    return { changed: true as const, credential, queuedCreated, reconciled, deferred };
  });
}

/**
 * Settle a PostgreSQL journal operation. Prefers a single atomic transaction fenced against
 * active legacy Hub `perm-lock:<sessionId>` leases. If an already-completed runtime receipt
 * exhausts the legacy lease wait budget, degrades safely by committing the irreversible receipt
 * and non-permission metadata immediately while retaining only permission fields in `op-meta`
 * (never rolling back `completed`, never returning 409, and never advancing permission revision).
 */
export async function reconcilePostgresOperation(
  deps: ReconcilePostgresDeps,
  requestId: string,
  outcome: OperationOutcome,
  waitTimeoutMs?: number,
): Promise<ReconcilePostgresOutcome> {
  try {
    return await runTransactionWithLegacyLeaseRetry(
      deps.runner,
      async (tx) => {
        const result = outcome.state === 'completed' ? outcome.receipt : outcome.error;
        const send = await tx.query<{ session: string; kind: Operation['kind'] }>(
          `UPDATE ${deps.tables.sends} SET state = $1, result = $2
           WHERE id = $3 AND state IN ('submitted', 'unknown') AND state <> $1
           RETURNING session, kind`,
          [outcome.state, JSON.stringify(result), requestId],
        );
        if (!send.rows.length) return { changed: false as const };
        const reconciled: ReconciledOperationSettlement['reconciled'] = {
          sessionId: send.rows[0].session,
          kind: send.rows[0].kind,
        };
        const session = outcome.state === 'completed' ? outcome.receipt.sessionId : undefined;
        const credential = deps.sessionCredentials.settlement(requestId, session);
        if (credential) {
          await tx.query(`UPDATE ${deps.tables.journalSettings} SET value = $1 WHERE key = $2`, [
            JSON.stringify(credential),
            'mcp-session:' + requestId,
          ]);
        }
        const pending =
          outcome.state !== 'unknown'
            ? await tx.query<{ value: string }>(
                `DELETE FROM ${deps.tables.journalSettings} WHERE key = $1 RETURNING value`,
                ['op-meta:' + requestId],
              )
            : await tx.query<{ value: string }>(
                `SELECT value FROM ${deps.tables.journalSettings} WHERE key = $1`,
                ['op-meta:' + requestId],
              );
        let queuedCreated = false;
        if (pending.rows.length) {
          const meta = parsePendingSecurity(pending.rows[0].value);
          reconciled.humanSend = meta.humanSend;
          if (outcome.state === 'completed') {
            queuedCreated = await deps.applyPendingSessionSecurityInTx(
              tx,
              requestId,
              meta,
              {
                lockAndIsolateSession: session,
                permissionSession: session ?? send.rows[0].session,
              },
              true,
            );
          }
        }
        return { changed: true as const, credential, queuedCreated, reconciled };
      },
      waitTimeoutMs,
    );
  } catch (error) {
    if (outcome.state !== 'completed' || !isPermissionLockContentionError(error)) {
      throw error;
    }
    const degraded = await settleCompletedDeferringPermissions(deps, requestId, outcome);
    if (!degraded.changed) return degraded;
    console.warn(
      'pier.permission_mode.deferred_legacy_lease',
      JSON.stringify({
        requestId,
        sessionId: outcome.receipt.sessionId ?? degraded.reconciled.sessionId,
        ...(error instanceof LegacyPermissionLeaseTimeoutError
          ? { leaseSessionId: error.sessionId }
          : { reason: 'advisory_lock_timeout' }),
        kind: degraded.reconciled.kind,
        deferredPermission: degraded.deferred,
      }),
    );
    return {
      changed: true,
      credential: degraded.credential,
      queuedCreated: degraded.queuedCreated,
      reconciled: degraded.reconciled,
    };
  }
}
