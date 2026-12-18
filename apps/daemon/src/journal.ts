import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Operation, PierMcpAccess, Receipt, SessionMcpProvider } from '@ai-pier/core';
import { isPermissionModeWithinCeiling, PierError } from '@ai-pier/core';
import {
  ACCESS_LINK_PATTERN,
  assertRecallMatches,
  attentionDismissalsKey,
  computeDispatchDigest,
  evaluatePermissionLockTransition,
  formatJournalOperation,
  hashSecret,
  journalOperationChannel,
  mapSessionIsolationRow,
  mergeAttentionDismissals,
  normalizeSendFailure,
  normalizeSessionIsolationInput,
  normalizeSessionTitleInput,
  parseAttentionDismissals,
  removeAttentionDismissals,
  resolveRecalledEntry,
  sessionArchiveKey,
  sessionArchiveKeyBounds,
  mapArchivedSessionIds,
  SHARE_TOKEN_LIFETIME_MS,
  UNCONFIRMED_DELIVERY_ERROR,
  validatePermissionLockInput,
  type JournalSendEntry,
} from './storage/journal-logic.ts';
import type {
  IssuedShareSession,
  JournalDispatchScope,
  MaybePromise,
  SessionIsolationMetadata,
  SessionPermissionLock,
  SessionProvidersHandle,
  SetSessionIsolationInput,
  ShareGrant,
  StoredSessionShare,
} from './storage/types.ts';
import { SessionMcpCredentials } from './storage/session-mcp-credentials.ts';
import {
  explicitSessionProvider,
  encodeSessionQuotaScope,
  decodeSessionQuotaScope,
} from './storage/session-provider-provenance.ts';
import { SqliteJournalAccess } from './storage/sqlite-journal-access.ts';

export const accessLinkPattern = ACCESS_LINK_PATTERN;
export const shareTokenLifetimeMs = SHARE_TOKEN_LIFETIME_MS;
export type {
  IssuedShareSession,
  JournalDispatchScope,
  SessionIsolationMetadata,
  SessionPermissionLock,
  SetSessionIsolationInput,
  ShareGrant,
  StoredSessionShare,
};

export { SessionMcpCredentials };

export class SendJournal extends SqliteJournalAccess {
  readonly sessionCredentials: SessionMcpCredentials;
  private closed = false;

  constructor(dir: string) {
    super(dir);
    const saveCredential = this.db.prepare(
      'INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)',
    );
    this.sessionCredentials = new SessionMcpCredentials(
      this.token,
      this.db.prepare("SELECT value FROM settings WHERE key LIKE 'mcp-session:%'").all() as {
        value: string;
      }[],
      (key, value) => {
        saveCredential.run(key, value);
      },
    );
    this.initializePassword();
  }

  sessionMcp(source: string, servers: SessionMcpProvider['servers']): SessionMcpProvider {
    const read = this.db.prepare('SELECT access FROM session_mcp WHERE source=? AND native_id=?');
    const write = this.db.prepare(
      'INSERT OR REPLACE INTO session_mcp(source,native_id,access) VALUES(?,?,?)',
    );
    return this.sessionCredentials.wrap(source, {
      servers,
      access(nativeId) {
        return read.get(source, nativeId)?.access as PierMcpAccess | undefined;
      },
      remember(nativeId, access) {
        write.run(source, nativeId, access);
      },
    });
  }

  sessionProviders(source: string): SessionProvidersHandle {
    const read = this.db.prepare(
      'SELECT provider_id,quota_scope FROM session_providers WHERE source=? AND native_id=?',
    );
    const write = this.db.prepare(
      'INSERT OR REPLACE INTO session_providers(source,native_id,provider_id,quota_scope) VALUES(?,?,?,?)',
    );
    return {
      assigned(nativeId: string) {
        return read.get(source, nativeId)?.provider_id as string | undefined;
      },
      scope(nativeId) {
        return decodeSessionQuotaScope(read.get(source, nativeId)?.quota_scope);
      },
      remember(nativeId, providerId, scope) {
        write.run(
          source,
          nativeId,
          explicitSessionProvider(providerId),
          encodeSessionQuotaScope(scope),
        );
      },
    };
  }

  rememberSessionPermissionMode(sessionId: string, mode: string) {
    const id = sessionId.trim();
    const permissionMode = mode.trim();
    if (!id || !permissionMode) return;
    const lock = this.sessionPermissionLock(id);
    if (lock && !isPermissionModeWithinCeiling(permissionMode, lock.maxPermissionMode)) return;
    this.db
      .prepare(
        'INSERT OR REPLACE INTO session_permissions(session_id,permission_mode,updated_at) VALUES(?,?,?)',
      )
      .run(id, permissionMode, new Date().toISOString());
  }

  sessionPermissionMode(sessionId: string): string | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    return this.db
      .prepare('SELECT permission_mode FROM session_permissions WHERE session_id=?')
      .get(id)?.permission_mode as string | undefined;
  }

  /**
   * Persist an unbreakable per-session permission mode ceiling.
   * Once locked, the ceiling can never be raised or cleared (only kept or tightened).
   */
  lockSessionPermissionMode(sessionId: string, maxPermissionMode: string): SessionPermissionLock {
    const { id, mode } = validatePermissionLockInput(sessionId, maxPermissionMode);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = this.db
        .prepare(
          'SELECT max_permission_mode, locked_at FROM session_permission_locks WHERE session_id=?',
        )
        .get(id) as { max_permission_mode: string; locked_at: string } | undefined;
      const existing = existingRow
        ? { maxPermissionMode: existingRow.max_permission_mode, lockedAt: existingRow.locked_at }
        : undefined;
      const now = new Date().toISOString();
      const transition = evaluatePermissionLockTransition(id, existing, mode, now);
      if (transition.action === 'unchanged') {
        this.db.exec('COMMIT');
        return transition.lock;
      }
      if (transition.action === 'insert') {
        this.db
          .prepare(
            'INSERT INTO session_permission_locks(session_id,max_permission_mode,locked_at) VALUES(?,?,?)',
          )
          .run(id, mode, now);
        this.db.exec('COMMIT');
        return transition.lock;
      }
      this.db
        .prepare(
          'UPDATE session_permission_locks SET max_permission_mode=?, locked_at=? WHERE session_id=?',
        )
        .run(mode, now, id);
      this.db
        .prepare(
          'INSERT OR REPLACE INTO session_permissions(session_id,permission_mode,updated_at) VALUES(?,?,?)',
        )
        .run(id, mode, now);
      this.db.exec('COMMIT');
      return transition.lock;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  sessionPermissionLock(sessionId: string): SessionPermissionLock | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    const row = this.db
      .prepare(
        'SELECT session_id, max_permission_mode, locked_at FROM session_permission_locks WHERE session_id=?',
      )
      .get(id) as
      | { session_id: string; max_permission_mode: string; locked_at: string }
      | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      maxPermissionMode: row.max_permission_mode,
      lockedAt: row.locked_at,
    };
  }

  allSessionPermissionLocks(): Map<string, SessionPermissionLock> {
    const rows = this.db
      .prepare('SELECT session_id, max_permission_mode, locked_at FROM session_permission_locks')
      .all() as Array<{ session_id: string; max_permission_mode: string; locked_at: string }>;
    const out = new Map<string, SessionPermissionLock>();
    for (const row of rows) {
      out.set(row.session_id, {
        sessionId: row.session_id,
        maxPermissionMode: row.max_permission_mode,
        lockedAt: row.locked_at,
      });
    }
    return out;
  }

  /** Persist host-side session visibility, ephemeral flag, and delegated owner without touching native transcripts. */
  setSessionIsolation(
    sessionId: string,
    input: SetSessionIsolationInput,
  ): SessionIsolationMetadata {
    const meta = normalizeSessionIsolationInput(sessionId, input, new Date().toISOString());
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_isolation(session_id, visibility, ephemeral, delegated_owner_id, updated_at)
         VALUES(?,?,?,?,?)`,
      )
      .run(
        meta.sessionId,
        meta.visibility,
        meta.ephemeral ? 1 : 0,
        meta.delegatedOwnerId ?? null,
        meta.updatedAt,
      );
    return meta;
  }

  sessionIsolation(sessionId: string): SessionIsolationMetadata | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    const row = this.db
      .prepare(
        'SELECT session_id, visibility, ephemeral, delegated_owner_id, updated_at FROM session_isolation WHERE session_id=?',
      )
      .get(id) as
      | {
          session_id: string;
          visibility: string;
          ephemeral: number;
          delegated_owner_id: string | null;
          updated_at: string;
        }
      | undefined;
    return row ? mapSessionIsolationRow(row) : undefined;
  }

  allSessionIsolations(): Map<string, SessionIsolationMetadata> {
    const rows = this.db
      .prepare(
        'SELECT session_id, visibility, ephemeral, delegated_owner_id, updated_at FROM session_isolation',
      )
      .all() as Array<{
      session_id: string;
      visibility: string;
      ephemeral: number;
      delegated_owner_id: string | null;
      updated_at: string;
    }>;
    const out = new Map<string, SessionIsolationMetadata>();
    for (const row of rows) {
      out.set(row.session_id, mapSessionIsolationRow(row));
    }
    return out;
  }

  setSessionTitle(sessionId: string, title: string | null): string | null {
    const normalized = normalizeSessionTitleInput(sessionId, title);
    if (normalized.title === null) {
      this.db.prepare('DELETE FROM session_titles WHERE session_id=?').run(normalized.id);
      return null;
    }
    this.db
      .prepare('INSERT OR REPLACE INTO session_titles(session_id, title, updated_at) VALUES(?,?,?)')
      .run(normalized.id, normalized.title, new Date().toISOString());
    return normalized.title;
  }

  sessionTitle(sessionId: string): string | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    return this.db.prepare('SELECT title FROM session_titles WHERE session_id=?').get(id)?.title as
      | string
      | undefined;
  }

  allSessionTitles(): Map<string, string> {
    const rows = this.db.prepare('SELECT session_id, title FROM session_titles').all() as Array<{
      session_id: string;
      title: string;
    }>;
    const out = new Map<string, string>();
    for (const row of rows) {
      out.set(row.session_id, row.title);
    }
    return out;
  }

  setSessionArchived(sessionId: string, archived: boolean, scope?: string): boolean {
    const key = sessionArchiveKey(sessionId, scope);
    if (archived) {
      this.db
        .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)')
        .run(key, new Date().toISOString());
    } else {
      this.db.prepare('DELETE FROM settings WHERE key=?').run(key);
    }
    return archived;
  }

  isSessionArchived(sessionId: string, scope?: string): boolean {
    const key = sessionArchiveKey(sessionId, scope);
    return Boolean(this.db.prepare('SELECT 1 FROM settings WHERE key=?').get(key));
  }

  archivedSessionIds(scope?: string): Set<string> {
    const { prefix, upperBound } = sessionArchiveKeyBounds(scope);
    const rows = this.db
      .prepare('SELECT key FROM settings WHERE key >= ? AND key < ?')
      .all(prefix, upperBound) as Array<{ key: string }>;
    return mapArchivedSessionIds(rows, prefix);
  }

  private find(id: string): JournalSendEntry | undefined {
    return this.db
      .prepare('SELECT session,digest,state,result,cwd,kind,created FROM sends WHERE id=?')
      .get(id) as unknown as JournalSendEntry | undefined;
  }

  private trySessionLock(session: string) {
    const lock = new DatabaseSync(join(this.locks, hashSecret(session) + '.sqlite'), {
      timeout: 0,
    });
    try {
      lock.exec('BEGIN IMMEDIATE');
      return lock;
    } catch (error) {
      lock.close();
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) return undefined;
      throw error;
    }
  }

  /** Only the holder of the session lock can prove that no prior dispatch is still running. */
  private settleUnowned(session: string) {
    const lost = this.db
      .prepare(
        `UPDATE sends SET state='unknown',result=?
      WHERE session=? AND state='submitted' RETURNING id`,
      )
      .all(JSON.stringify(UNCONFIRMED_DELIVERY_ERROR), session);
    for (const { id } of lost)
      journalOperationChannel.publish({
        session,
        operationId: id,
        state: 'unknown',
        reason: 'released_without_receipt',
      });
  }

  private observed(id: string, row: JournalSendEntry) {
    if (row.state !== 'submitted') return row;
    const lock = this.trySessionLock(row.session);
    if (lock) {
      try {
        this.settleUnowned(row.session);
      } finally {
        lock.close();
      }
    }
    return this.find(id)!;
  }

  private recall(id: string, session: string, digest: string): Receipt | undefined {
    const saved = this.find(id);
    if (!saved) return;
    assertRecallMatches(saved, session, digest);
    const row = this.observed(id, saved);
    return resolveRecalledEntry(row);
  }

  async dispatch(
    session: string,
    text: string,
    id: string,
    send: () => Promise<Receipt>,
    scope: JournalDispatchScope,
  ): Promise<Receipt> {
    const digest = computeDispatchDigest(text, scope);
    const saved = this.recall(id, session, digest);
    if (saved) return saved;

    const lock = this.trySessionLock(session);
    if (!lock) throw new PierError('send_in_progress', '这段会话正在处理另一次操作', 409);
    try {
      this.settleUnowned(session);
      const claim = this.db
        .prepare(
          "INSERT OR IGNORE INTO sends(id,session,cwd,kind,digest,state) VALUES(?,?,?,?,?,'submitted')",
        )
        .run(id, session, scope.cwd, scope.kind, digest);
      if (!claim.changes) return this.recall(id, session, digest)!;
      let receipt: Receipt;
      try {
        receipt = scope.creation
          ? await this.sessionCredentials.create(id, scope, send)
          : await send();
      } catch (cause) {
        const error = normalizeSendFailure(cause);
        this.db
          .prepare('UPDATE sends SET state=?, result=? WHERE id=?')
          .run(
            error.code === 'delivery_unknown' ? 'unknown' : 'failed',
            JSON.stringify({ code: error.code, message: error.message, status: error.status }),
            id,
          );
        throw error;
      }
      this.db
        .prepare("UPDATE sends SET state='completed', result=? WHERE id=?")
        .run(JSON.stringify(receipt), id);
      const targetSessionId = scope.creation ? receipt.sessionId : (receipt.sessionId ?? session);
      if (targetSessionId && scope.settings?.permissionMode) {
        this.rememberSessionPermissionMode(targetSessionId, scope.settings.permissionMode);
      }
      return receipt;
    } finally {
      lock.close();
    }
  }

  hasOperation(requestId: string) {
    return !!this.db.prepare('SELECT 1 FROM sends WHERE id=?').get(requestId);
  }

  operation(requestId: string, authorize?: (session: string, cwd: string) => void): Operation {
    const saved = this.find(requestId);
    if (!saved) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    authorize?.(saved.session, saved.cwd);
    const row = this.observed(requestId, saved);
    return formatJournalOperation(requestId, row);
  }

  async operationAsync(
    requestId: string,
    authorize?: (session: string, cwd: string) => MaybePromise<void>,
  ): Promise<Operation> {
    const saved = this.find(requestId);
    if (!saved) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    await authorize?.(saved.session, saved.cwd);
    const row = this.observed(requestId, saved);
    return formatJournalOperation(requestId, row);
  }

  attentionDismissals(scope = 'admin'): Record<string, string> {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get(attentionDismissalsKey(scope)) as { value?: string } | undefined;
    return parseAttentionDismissals(row?.value);
  }

  private saveAttentionDismissals(map: Record<string, string>, scope = 'admin') {
    this.db
      .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)')
      .run(attentionDismissalsKey(scope), JSON.stringify(map));
    return map;
  }

  dismissAttention(
    items: readonly { sessionId: string; updatedAt: string }[],
    scope = 'admin',
  ): Record<string, string> {
    return this.saveAttentionDismissals(
      mergeAttentionDismissals(this.attentionDismissals(scope), items),
      scope,
    );
  }

  restoreAttention(sessionIds?: readonly string[], scope = 'admin'): Record<string, string> {
    return this.saveAttentionDismissals(
      removeAttentionDismissals(this.attentionDismissals(scope), sessionIds),
      scope,
    );
  }

  ping(): boolean {
    if (this.closed) return false;
    try {
      return Boolean(this.db.prepare('SELECT 1 AS ok').get());
    } catch {
      return false;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL checkpoint during shutdown.
    }
    this.db.close();
  }
}
