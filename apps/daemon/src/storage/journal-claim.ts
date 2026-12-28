import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PierError, type Operation } from '@ai-pier/core';
import {
  assertRecallMatches,
  formatJournalOperation,
  isRetryableLegacyFailedEntry,
  type JournalSendEntry,
} from './journal-logic.ts';
import { resolveScopeDeliveryMode } from './send-in-progress.ts';
import type { JournalLeaseOwner } from './postgres-journal-lease.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import type { SessionMcpCredentials } from './session-mcp-credentials.ts';
import type { JournalDispatchScope, MaybePromise, SqlExecutor } from './types.ts';

const MAX_OPERATION_AUTHORIZE_ATTEMPTS = 3;

export function hasJournalRowGenerationChanged(
  before: JournalSendEntry,
  after: JournalSendEntry,
): boolean {
  return (
    before.session !== after.session ||
    before.cwd !== after.cwd ||
    before.digest !== after.digest ||
    (before.claim_token ?? null) !== (after.claim_token ?? null)
  );
}

export function sqliteReleaseTransientClaim(
  db: DatabaseSync,
  transaction: <T>(work: () => T) => T,
  sessionCredentials: SessionMcpCredentials,
  requestId: string,
  claimToken: string,
): boolean {
  if (!claimToken.trim()) return false;
  let releasedCredential = false;
  const released = transaction(() => {
    const removed = db
      .prepare("DELETE FROM sends WHERE id=? AND state='submitted' AND claim_token=?")
      .run(requestId, claimToken);
    if (!Number(removed.changes ?? 0)) return false;
    db.prepare('DELETE FROM settings WHERE key=?').run('op-meta:' + requestId);
    if (sessionCredentials.canReleasePending(requestId)) {
      db.prepare('DELETE FROM settings WHERE key=?').run('mcp-session:' + requestId);
      releasedCredential = true;
    }
    return true;
  });
  if (released && releasedCredential) {
    sessionCredentials.releasePending(requestId);
  }
  return released;
}

export function sqliteClaimSendForDispatch(
  db: DatabaseSync,
  transaction: <T>(work: () => T) => T,
  sessionCredentials: SessionMcpCredentials,
  find: (id: string) => JournalSendEntry | undefined,
  id: string,
  session: string,
  digest: string,
  scope: JournalDispatchScope,
): string | undefined {
  const claimToken = randomUUID();
  const createdAt = new Date().toISOString();
  const deliveryMode = resolveScopeDeliveryMode(scope) ?? null;
  const principalId = scope.principalId?.trim() || null;
  let releasedCredential = false;
  const claimed = transaction(() => {
    const claim = db
      .prepare(
        "INSERT OR IGNORE INTO sends(id,session,cwd,kind,digest,state,created,claim_token,delivery_mode,principal_id) VALUES(?,?,?,?,?,'submitted',?,?,?,?)",
      )
      .run(
        id,
        session,
        scope.cwd,
        scope.kind,
        digest,
        createdAt,
        claimToken,
        deliveryMode,
        principalId,
      );
    if (claim.changes) return true;
    const existing = find(id);
    if (!existing) return false;
    assertRecallMatches(existing, session, digest);
    if (!isRetryableLegacyFailedEntry(existing)) return false;
    const healed = db.prepare("DELETE FROM sends WHERE id=? AND state='failed'").run(id);
    if (!Number(healed.changes ?? 0)) return false;
    db.prepare('DELETE FROM settings WHERE key=?').run('op-meta:' + id);
    if (sessionCredentials.canReleasePending(id)) {
      db.prepare('DELETE FROM settings WHERE key=?').run('mcp-session:' + id);
      releasedCredential = true;
    }
    const reclaimed = db
      .prepare(
        "INSERT OR IGNORE INTO sends(id,session,cwd,kind,digest,state,created,claim_token,delivery_mode,principal_id) VALUES(?,?,?,?,?,'submitted',?,?,?,?)",
      )
      .run(
        id,
        session,
        scope.cwd,
        scope.kind,
        digest,
        createdAt,
        claimToken,
        deliveryMode,
        principalId,
      );
    return Boolean(reclaimed.changes);
  });
  if (claimed && releasedCredential) {
    sessionCredentials.releasePending(id);
  }
  return claimed ? claimToken : undefined;
}

export async function pgReleaseTransientClaim(
  runTransaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>,
  tables: Pick<PostgresTableNames, 'sends' | 'journalSettings'>,
  sessionCredentials: SessionMcpCredentials,
  requestId: string,
  claimToken: string,
): Promise<boolean> {
  if (!claimToken.trim()) return false;
  let releasedCredential = false;
  const released = await runTransaction(async (tx) => {
    const removed = await tx.query<{ id: string }>(
      `DELETE FROM ${tables.sends}
        WHERE id = $1 AND state = 'submitted' AND claim_token = $2
        RETURNING id`,
      [requestId, claimToken],
    );
    if (!removed.rows.length) return false;
    await tx.query(`DELETE FROM ${tables.journalSettings} WHERE key = $1`, [
      'op-meta:' + requestId,
    ]);
    if (sessionCredentials.canReleasePending(requestId)) {
      await tx.query(`DELETE FROM ${tables.journalSettings} WHERE key = $1`, [
        'mcp-session:' + requestId,
      ]);
      releasedCredential = true;
    }
    return true;
  });
  if (released && releasedCredential) {
    sessionCredentials.releasePending(requestId);
  }
  return released;
}

export async function pgClaimSendForDispatch(
  tx: SqlExecutor,
  tables: Pick<PostgresTableNames, 'sends' | 'journalSettings'>,
  leaseOwner: JournalLeaseOwner,
  sessionCredentials: SessionMcpCredentials,
  id: string,
  session: string,
  digest: string,
  scope: JournalDispatchScope,
): Promise<{ claimToken?: string; releasedCredential: boolean }> {
  const claimToken = randomUUID();
  const deliveryMode = resolveScopeDeliveryMode(scope) ?? null;
  const principalId = scope.principalId?.trim() || null;
  const insertClaim = () =>
    tx.query<{ id: string }>(
      `INSERT INTO ${tables.sends}
         (id, session, cwd, kind, digest, state, created, owner_instance_id, lease_expires_at, claim_token, delivery_mode, principal_id)
       VALUES ($1, $2, $3, $4, $5, 'submitted', $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [
        id,
        session,
        scope.cwd,
        scope.kind,
        digest,
        new Date().toISOString(),
        leaseOwner.instanceId,
        leaseOwner.expiresAt(),
        claimToken,
        deliveryMode,
        principalId,
      ],
    );
  const claim = await insertClaim();
  if (claim.rows.length > 0) return { claimToken, releasedCredential: false };
  const existingRes = await tx.query<JournalSendEntry & Record<string, unknown>>(
    `SELECT session, digest, state, result, cwd, kind, created, claim_token, delivery_mode, principal_id
       FROM ${tables.sends}
      WHERE id = $1`,
    [id],
  );
  const existing = existingRes.rows[0];
  if (!existing) return { releasedCredential: false };
  assertRecallMatches(existing, session, digest);
  if (!isRetryableLegacyFailedEntry(existing)) return { releasedCredential: false };
  const healed = await tx.query<{ id: string }>(
    `DELETE FROM ${tables.sends} WHERE id = $1 AND state = 'failed' RETURNING id`,
    [id],
  );
  if (!healed.rows.length) return { releasedCredential: false };
  await tx.query(`DELETE FROM ${tables.journalSettings} WHERE key = $1`, ['op-meta:' + id]);
  let releasedCredential = false;
  if (sessionCredentials.canReleasePending(id)) {
    await tx.query(`DELETE FROM ${tables.journalSettings} WHERE key = $1`, ['mcp-session:' + id]);
    releasedCredential = true;
  }
  const reclaimed = await insertClaim();
  return {
    claimToken: reclaimed.rows.length > 0 ? claimToken : undefined,
    releasedCredential: reclaimed.rows.length > 0 && releasedCredential,
  };
}

/**
 * Observe and format a stored operation synchronously, handling transient release (`undefined`)
 * and re-running authorization if the row generation changed while checking locks.
 */
export function resolveOperationSync(
  requestId: string,
  find: (id: string) => JournalSendEntry | undefined,
  observe: (id: string, row: JournalSendEntry) => JournalSendEntry | undefined,
  authorize?: (session: string, cwd: string) => void,
): Operation {
  let saved = find(requestId);
  for (let attempt = 0; attempt < MAX_OPERATION_AUTHORIZE_ATTEMPTS; attempt += 1) {
    if (!saved) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    authorize?.(saved.session, saved.cwd);
    const observed = observe(requestId, saved);
    if (!observed) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    if (!hasJournalRowGenerationChanged(saved, observed)) {
      return formatJournalOperation(requestId, observed);
    }
    saved = observed;
  }
  throw new PierError('send_in_progress', '操作状态正在切换，请稍后重试。', 409);
}

/**
 * Observe and format a stored operation across async authorization boundaries.
 * Never trusts pre-await rows blindly: re-reads after async authorization, returns 404 when a
 * transient claim was released, and re-authorizes whenever the row generation changes.
 */
export async function resolveOperationAsync(
  requestId: string,
  find: (id: string) => MaybePromise<JournalSendEntry | undefined>,
  observe: (id: string, row: JournalSendEntry) => MaybePromise<JournalSendEntry | undefined>,
  authorize?: (session: string, cwd: string) => MaybePromise<void>,
): Promise<Operation> {
  let saved = await find(requestId);
  for (let attempt = 0; attempt < MAX_OPERATION_AUTHORIZE_ATTEMPTS; attempt += 1) {
    if (!saved) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    await authorize?.(saved.session, saved.cwd);
    const postAuth = authorize ? await find(requestId) : saved;
    if (!postAuth) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    if (hasJournalRowGenerationChanged(saved, postAuth)) {
      saved = postAuth;
      continue;
    }
    const observed = await observe(requestId, postAuth);
    if (!observed) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    if (!hasJournalRowGenerationChanged(postAuth, observed)) {
      return formatJournalOperation(requestId, observed);
    }
    saved = observed;
  }
  throw new PierError('send_in_progress', '操作状态正在切换，请稍后重试。', 409);
}
