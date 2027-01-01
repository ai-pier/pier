import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BrokerDetachedError,
  brokerOperationScope,
  type BrokerBindingMutation,
  type BrokerDispatchContext,
} from './runtime-broker-protocol.ts';
import type { Operation, PierMcpAccess, Receipt, SessionMcpProvider } from '@ai-pier/core';
import { isPermissionModeWithinCeiling, PierError } from '@ai-pier/core';
import {
  ACCESS_LINK_PATTERN,
  assertRecallMatches,
  attentionDismissalsKey,
  attentionDismissalsRevisionKey,
  computeDispatchDigest,
  evaluatePermissionLockTransition,
  hashSecret,
  isRetryableLegacyFailedEntry,
  isTransientPreDeliveryJournalError,
  journalOperationChannel,
  mapSessionIsolationRow,
  mergeAttentionDismissals,
  normalizeSendFailure,
  normalizeSessionIsolationInput,
  normalizeSessionTitleInput,
  parseAttentionDismissals,
  parseAttentionDismissalsRevision,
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
import {
  resolveOperationAsync,
  resolveOperationSync,
  sqliteClaimSendForDispatch,
  sqliteReleaseTransientClaim,
} from './storage/journal-claim.ts';
import {
  buildSendInProgressError,
  callerContextFromScope,
  createInFlightSnapshot,
  isLiveSqliteSubmittedOwner,
  querySqliteVerifiedActiveSend,
  resolveContendedDispatchError,
  type ActiveSendSnapshot,
} from './storage/send-in-progress.ts';
import type {
  IssuedShareSession,
  JournalDispatchScope,
  JournalStoreInput,
  MaybePromise,
  OperationOutcome,
  PendingOperationSecurity,
  PendingSessionCreated,
  ReconciledOperationEvent,
  RememberPermissionOptions,
  RuntimeBindings,
  SessionIsolationMetadata,
  SessionPermissionLock,
  SessionPermissionPreference,
  SessionProvidersHandle,
  SetSessionIsolationInput,
  ShareGrant,
  StoredSessionShare,
} from './storage/types.ts';
import {
  SessionMcpCredentials,
  type SessionCredentialRecord,
} from './storage/session-mcp-credentials.ts';
import {
  explicitSessionProvider,
  encodeSessionQuotaScope,
  decodeSessionQuotaScope,
} from './storage/session-provider-provenance.ts';
import { SqliteJournalAccess } from './storage/sqlite-journal-access.ts';
import { SqliteSessionQueueStore } from './session-queue-store.ts';
import type { SessionQueueStore } from './session-queue-types.ts';
import type { SessionReadCursorStore } from './storage/read-cursors.ts';
import { SqliteSessionReadCursorStore } from './storage/sqlite-read-cursors.ts';
import type { PluginStateStore } from './storage/plugin-state-store.ts';
import { SqlitePluginStateStore } from './storage/sqlite-plugin-state.ts';
import {
  registerJournalInputBindings,
  SqliteInputBindingStore,
  startInputBindingMaintenanceScheduler,
  type InputBindingMaintenanceHandle,
} from './storage/input-binding/index.ts';
import { commitOperationReceiptBinding } from './input-delivery/binding-lifecycle.ts';
import { reportSendFailureDiagnostic } from './storage/send-failure-diagnostics.ts';
import {
  encodePendingSecurity,
  expectedPermissionRevision,
  parsePendingSecurity,
  pendingPermissionOptions,
  permissionRevision,
} from './storage/permission-revision.ts';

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

export { SessionMcpCredentials, type SessionCredentialRecord };

/** Run only after a durable claim. Detaching releases this process, not the native operation. */
export async function deliverClaimedOperation(
  journal: Pick<
    JournalStoreInput,
    'savePendingOperationSecurity' | 'reconcileOperation' | 'releaseTransientClaim'
  > & {
    sessionCredentials: SessionMcpCredentials;
  },
  id: string,
  send: () => Promise<Receipt>,
  scope: JournalDispatchScope,
  claimToken?: string,
) {
  const context: BrokerDispatchContext = {
    requestId: id,
    cwd: scope.cwd,
    ...(claimToken ? { claimToken } : {}),
  };
  const deliver = () => brokerOperationScope.run(context, send);
  let receipt: Receipt;
  let persisted = false;
  let detached = false;
  try {
    try {
      // Single-turn permission overrides (`identitySettings.permissionMode`) are operation-scoped
      // and must never be persisted to session_permissions. Only daemon-enforced ceiling/policy
      // injections (when the caller did not specify a per-turn override) may be remembered.
      const isSingleTurnPermissionOverride = Boolean(scope.identitySettings?.permissionMode);
      if (!scope.creation && scope.settings?.permissionMode && !isSingleTurnPermissionOverride) {
        await journal.savePendingOperationSecurity(id, {
          permissionMode: scope.settings.permissionMode,
          persistPermission: true,
          ...('permissionRevision' in scope && {
            permissionRevision: scope.permissionRevision,
          }),
        });
      }
      receipt = scope.creation
        ? await journal.sessionCredentials.create(id, scope, deliver)
        : await deliver();
    } catch (cause) {
      if (cause instanceof BrokerDetachedError) {
        detached = true;
        throw cause;
      }
      // Preserve the earliest bare-error facts (name/errno/stack) in daemon
      // diagnostics before normalization discards them. Typed PierErrors already
      // carry their stable code/message and need no raw-fact extraction.
      if (!(cause instanceof PierError)) reportSendFailureDiagnostic(cause);
      const error = normalizeSendFailure(cause);
      if (isTransientPreDeliveryJournalError(error)) {
        if (claimToken) await journal.releaseTransientClaim?.(id, claimToken);
        throw error;
      }
      await journal.reconcileOperation(id, {
        state: error.code === 'delivery_unknown' ? 'unknown' : 'failed',
        error: {
          code: error.code,
          message: error.message,
          status: error.status,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      });
      persisted = true;
      throw error;
    }
    await journal.reconcileOperation(id, { state: 'completed', receipt });
    persisted = true;
    return receipt;
  } finally {
    if (!detached) context.onSettled?.(persisted);
  }
}

export class SendJournal extends SqliteJournalAccess {
  readonly sessionCredentials: SessionMcpCredentials;
  readonly sessionQueue: SessionQueueStore;
  readonly readCursors: SessionReadCursorStore;
  readonly pluginState: PluginStateStore;
  readonly inputBindings: SqliteInputBindingStore;
  private readonly inputBindingMaintenance: InputBindingMaintenanceHandle;
  private isActive?: (requestId: string) => boolean;
  private readonly pendingCreatedListeners = new Set<() => void>();
  private readonly operationReconciledListeners = new Set<
    (event: ReconciledOperationEvent) => void
  >();
  private readonly inFlightSessionOps = new Map<string, ActiveSendSnapshot>();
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
    this.sessionQueue = new SqliteSessionQueueStore(this.db);
    this.readCursors = new SqliteSessionReadCursorStore(this.db);
    this.pluginState = new SqlitePluginStateStore(this.db);
    this.inputBindings = new SqliteInputBindingStore(this.db, this.directory);
    registerJournalInputBindings(this, this.sessionCredentials, this.inputBindings);
    this.inputBindingMaintenance = startInputBindingMaintenanceScheduler(this.inputBindings);
    this.initializePassword();
  }

  runtimeBindings(): RuntimeBindings {
    const mcp = this.db.prepare('SELECT source,native_id,access FROM session_mcp').all();
    const providers = this.db
      .prepare('SELECT source,native_id,provider_id,quota_scope FROM session_providers')
      .all();
    const providerScopes = new Map<string, import('@ai-pier/core').LocalQuotaScope>();
    for (const row of providers) {
      const scope = decodeSessionQuotaScope(row.quota_scope);
      if (scope) providerScopes.set(row.source + '\0' + row.native_id, scope);
    }
    return this.sessionCredentials.runtimeBindings(
      new Map(mcp.map((row) => [row.source + '\0' + row.native_id, row.access as PierMcpAccess])),
      new Map(providers.map((row) => [row.source + '\0' + row.native_id, String(row.provider_id)])),
      providerScopes,
    );
  }

  async applyRuntimeBinding(mutation: BrokerBindingMutation) {
    const { source, nativeId } = mutation;
    if (mutation.type === 'provider.remember') {
      this.sessionProviders(source).remember(nativeId, mutation.providerId, mutation.scope);
    } else if (!(await this.sessionCredentials.rememberBroker(mutation))) {
      this.rememberMcp(source, nativeId, mutation.access);
    }
  }

  private rememberMcp(source: string, nativeId: string, access: PierMcpAccess) {
    this.db
      .prepare('INSERT OR REPLACE INTO session_mcp(source,native_id,access) VALUES(?,?,?)')
      .run(source, nativeId, access);
  }
  sessionMcp(source: string, servers: SessionMcpProvider['servers']): SessionMcpProvider {
    const read = this.db.prepare('SELECT access FROM session_mcp WHERE source=? AND native_id=?');
    return this.sessionCredentials.wrap(source, {
      servers,
      access(nativeId) {
        return read.get(source, nativeId)?.access as PierMcpAccess | undefined;
      },
      remember: (nativeId, access) => this.rememberMcp(source, nativeId, access),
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

  rememberSessionPermissionMode(
    sessionId: string,
    mode: string,
    options?: RememberPermissionOptions,
  ): boolean {
    return this.transaction(() => this.rememberPermission(sessionId, mode, options));
  }

  /** Caller holds BEGIN IMMEDIATE across the read, comparison and write. */
  private rememberPermission(sessionId: string, mode: string, options?: RememberPermissionOptions) {
    const expected = expectedPermissionRevision(options);
    const id = sessionId.trim();
    const permissionMode = mode.trim();
    if (!id || !permissionMode) return false;
    const lock = this.sessionPermissionLock(id);
    if (lock && !isPermissionModeWithinCeiling(permissionMode, lock.maxPermissionMode))
      return false;
    const { revision } = this.sessionPermissionPreference(id);
    if (expected !== undefined && expected !== revision) return false;
    this.db
      .prepare(
        `INSERT INTO session_permissions(session_id,permission_mode,updated_at,revision)
         VALUES(?,?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET
           permission_mode=excluded.permission_mode,
           updated_at=excluded.updated_at,
           revision=excluded.revision`,
      )
      .run(id, permissionMode, new Date().toISOString(), permissionRevision(revision + 1));
    return true;
  }

  sessionPermissionMode(sessionId: string): string | undefined {
    return this.sessionPermissionPreference(sessionId).mode;
  }

  sessionPermissionPreference(sessionId: string): SessionPermissionPreference {
    const id = sessionId.trim();
    if (!id) return { revision: 0 };
    const row = this.db
      .prepare('SELECT permission_mode, revision FROM session_permissions WHERE session_id=?')
      .get(id);
    if (!row) return { revision: 0 };
    return {
      ...(typeof row.permission_mode === 'string' && { mode: row.permission_mode }),
      revision: permissionRevision(row.revision),
    };
  }

  /** A permission ceiling can only be kept or tightened. */
  lockSessionPermissionMode(sessionId: string, maxPermissionMode: string): SessionPermissionLock {
    return this.transaction(() => this.lockPermission(sessionId, maxPermissionMode));
  }

  private lockPermission(sessionId: string, maxPermissionMode: string): SessionPermissionLock {
    const { id, mode } = validatePermissionLockInput(sessionId, maxPermissionMode);
    const existing = this.sessionPermissionLock(id);
    const now = new Date().toISOString();
    const transition = evaluatePermissionLockTransition(id, existing, mode, now);
    if (transition.action !== 'unchanged') {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO session_permission_locks(session_id,max_permission_mode,locked_at) VALUES(?,?,?)',
        )
        .run(id, mode, now);
      if (transition.action === 'tighten') this.rememberPermission(id, mode);
    }
    return transition.lock;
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
      .prepare(
        'SELECT session,digest,state,result,cwd,kind,created,claim_token,delivery_mode,principal_id FROM sends WHERE id=?',
      )
      .get(id) as unknown as JournalSendEntry | undefined;
  }

  private trySessionLock(session: string) {
    const lockPath = join(this.locks, hashSecret(session) + '.sqlite');
    const lock = new DatabaseSync(lockPath, { timeout: 0 });
    try {
      lock.exec('BEGIN IMMEDIATE');
      this.lockToucher.touch(lockPath);
      return lock;
    } catch (error) {
      lock.close();
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) return undefined;
      throw error;
    }
  }

  setActiveOperationProbe(probe: (requestId: string) => boolean) {
    this.isActive = probe;
  }

  savePendingOperationSecurity(requestId: string, meta: PendingOperationSecurity) {
    this.transaction(() => {
      const key = 'op-meta:' + requestId;
      const existing = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as
        | { value: string }
        | undefined;
      this.db
        .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
        .run(key, encodePendingSecurity(existing?.value, meta));
    });
  }

  onPendingSessionCreated(listener: () => void): () => void {
    this.pendingCreatedListeners.add(listener);
    return () => {
      this.pendingCreatedListeners.delete(listener);
    };
  }

  onOperationReconciled(listener: (event: ReconciledOperationEvent) => void): () => void {
    this.operationReconciledListeners.add(listener);
    return () => {
      this.operationReconciledListeners.delete(listener);
    };
  }

  listPendingSessionCreated(): PendingSessionCreated[] {
    const rows = this.db
      .prepare("SELECT value FROM settings WHERE key LIKE 'op-created:%'")
      .all() as { value: string }[];
    const items: PendingSessionCreated[] = [];
    for (const row of rows) {
      try {
        items.push(JSON.parse(row.value) as PendingSessionCreated);
      } catch {
        /* Ignore malformed leftover entry. */
      }
    }
    return items;
  }

  clearPendingSessionCreated(requestId: string) {
    this.db.prepare('DELETE FROM settings WHERE key=?').run('op-created:' + requestId);
  }

  reconcileOperation(
    requestId: string,
    outcome: OperationOutcome,
    options?: { notifyPendingCreated?: boolean },
  ): boolean {
    let credential: SessionCredentialRecord | undefined;
    let queuedCreated = false;
    let reconciled:
      | {
          sessionId: string;
          kind: Operation['kind'];
          humanSend?: PendingOperationSecurity['humanSend'];
        }
      | undefined;
    const changed = this.transaction(() => {
      const result = outcome.state === 'completed' ? outcome.receipt : outcome.error;
      const send = this.db
        .prepare(
          `UPDATE sends SET state=?, result=? WHERE id=? AND state IN ('submitted','unknown')
         AND state<>? RETURNING session, kind`,
        )
        .get(outcome.state, JSON.stringify(result), requestId, outcome.state);
      if (!send) return false;
      reconciled = { sessionId: String(send.session), kind: send.kind as Operation['kind'] };
      const session = outcome.state === 'completed' ? outcome.receipt.sessionId : undefined;
      credential = this.sessionCredentials.settlement(requestId, session);
      if (credential) {
        this.db
          .prepare('UPDATE settings SET value=? WHERE key=?')
          .run(JSON.stringify(credential), 'mcp-session:' + requestId);
      }
      const metaRow =
        outcome.state !== 'unknown'
          ? this.db
              .prepare('DELETE FROM settings WHERE key=? RETURNING value')
              .get('op-meta:' + requestId)
          : this.db.prepare('SELECT value FROM settings WHERE key=?').get('op-meta:' + requestId);
      if (metaRow) {
        const meta = parsePendingSecurity(metaRow.value);
        reconciled.humanSend = meta.humanSend;
        if (outcome.state === 'completed') {
          if (session && meta.maxPermissionMode)
            this.lockPermission(session, meta.maxPermissionMode);
          if (meta.permissionMode && meta.persistPermission === true)
            this.rememberPermission(
              session ?? String(send.session),
              meta.permissionMode,
              pendingPermissionOptions(meta),
            );
          if (session && meta.isolation) this.setSessionIsolation(session, meta.isolation);
          if (session && meta.sessionCreated) {
            this.db
              .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
              .run(
                'op-created:' + requestId,
                JSON.stringify({ ...meta.sessionCreated, sessionId: session }),
              );
            queuedCreated = true;
          }
        }
      }
      return true;
    });
    if (credential) this.sessionCredentials.index(credential);
    if (changed) {
      if (outcome.state === 'completed') {
        void commitOperationReceiptBinding({
          store: this.inputBindings,
          operationId: requestId,
          receipt: outcome.receipt,
        }).catch((error: unknown) => {
          console.warn(
            'pier.input_binding.receipt_commit_failed',
            JSON.stringify({
              operationId: requestId,
              sessionId: reconciled?.sessionId,
              code: error instanceof PierError ? error.code : undefined,
              error: error instanceof Error ? error.name : 'unknown',
            }),
          );
        });
      } else if (outcome.state === 'failed') {
        try {
          this.inputBindings.markTerminal({ operationId: requestId, state: 'failed' });
          this.inputBindings.cleanupUnreferencedStagedAssets(requestId);
        } catch (error: unknown) {
          console.warn(
            'pier.input_binding.failed_cleanup_error',
            JSON.stringify({
              operationId: requestId,
              sessionId: reconciled?.sessionId,
              code: error instanceof PierError ? error.code : undefined,
              error: error instanceof Error ? error.name : 'unknown',
            }),
          );
        }
      }
      // Note: on `outcome.state === 'unknown'`, NEVER delete staged assets or binding!
    }
    if (queuedCreated && options?.notifyPendingCreated) {
      for (const listener of [...this.pendingCreatedListeners]) listener();
    }
    if (changed && reconciled && options?.notifyPendingCreated) {
      const event: ReconciledOperationEvent = {
        requestId,
        sessionId: reconciled.sessionId,
        kind: reconciled.kind,
        outcome,
        ...(reconciled.humanSend && { humanSend: reconciled.humanSend }),
      };
      for (const listener of [...this.operationReconciledListeners]) listener(event);
    }
    return changed;
  }

  /**
   * Remote fork/create operations have no Hub-local `sends` row, so reconcileOperation
   * cannot bind their security meta. Apply it to the settled real remote session once.
   */
  applyPendingOperationSecurity(
    requestId: string,
    sessionId: string,
    options?: { queueSessionCreated?: boolean },
  ): boolean {
    let queuedCreated = false;
    const queueSessionCreated = options?.queueSessionCreated !== false;
    const changed = this.transaction(() => {
      const key = 'op-meta:' + requestId;
      const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as
        | { value: string }
        | undefined;
      if (!row) return false;
      const meta = parsePendingSecurity(row.value);
      if (meta.maxPermissionMode) this.lockPermission(sessionId, meta.maxPermissionMode);
      if (meta.permissionMode && meta.persistPermission === true)
        this.rememberPermission(sessionId, meta.permissionMode, pendingPermissionOptions(meta));
      if (meta.isolation) this.setSessionIsolation(sessionId, meta.isolation);
      if (queueSessionCreated && meta.sessionCreated) {
        this.db
          .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
          .run('op-created:' + requestId, JSON.stringify({ ...meta.sessionCreated, sessionId }));
        queuedCreated = true;
      }
      this.db.prepare('DELETE FROM settings WHERE key=?').run(key);
      return true;
    });
    if (changed && queuedCreated)
      for (const listener of [...this.pendingCreatedListeners]) listener();
    return changed;
  }

  clearPendingOperationSecurity(requestId: string): boolean {
    const res = this.db.prepare('DELETE FROM settings WHERE key=?').run('op-meta:' + requestId);
    return Number(res.changes ?? 0) > 0;
  }

  /** Atomically release an undelivered `submitted` claim matching its non-empty claimToken. */
  releaseTransientClaim(requestId: string, claimToken: string): boolean {
    const released = sqliteReleaseTransientClaim(
      this.db,
      (work) => this.transaction(work),
      this.sessionCredentials,
      requestId,
      claimToken,
    );
    if (released) {
      this.inputBindings.markTerminal({ operationId: requestId, state: 'cancelled' });
      this.inputBindings.cleanupUnreferencedStagedAssets(requestId);
    }
    return released;
  }

  private notifyReconciled(events: readonly ReconciledOperationEvent[]) {
    for (const event of events) {
      for (const listener of [...this.operationReconciledListeners]) listener(event);
    }
  }

  /** A released session lock does not end operations still owned by the broker. */
  private settleUnowned(session: string): ReconciledOperationEvent[] {
    const rows = this.db
      .prepare("SELECT id, kind FROM sends WHERE session=? AND state='submitted'")
      .all(session) as { id: string; kind: string }[];
    const settled: ReconciledOperationEvent[] = [];
    for (const { id, kind } of rows) {
      if (this.isActive?.(id)) continue;
      const update = this.db
        .prepare("UPDATE sends SET state='unknown',result=? WHERE id=? AND state='submitted'")
        .run(JSON.stringify(UNCONFIRMED_DELIVERY_ERROR), id);
      if (!update.changes) continue;
      journalOperationChannel.publish({
        session,
        operationId: id,
        state: 'unknown',
        reason: 'released_without_receipt',
      });
      settled.push({
        requestId: id,
        sessionId: session,
        kind: (kind as Operation['kind']) ?? 'message',
        outcome: { state: 'unknown', error: UNCONFIRMED_DELIVERY_ERROR },
      });
    }
    return settled;
  }

  private observed(id: string, row: JournalSendEntry): JournalSendEntry | undefined {
    if (row.state !== 'submitted') return row;
    let settled: ReconciledOperationEvent[] = [];
    const lock = this.trySessionLock(row.session);
    if (lock) {
      try {
        settled = this.settleUnowned(row.session);
      } finally {
        lock.close();
      }
    }
    if (settled.length) this.notifyReconciled(settled);
    return this.find(id);
  }

  private recall(
    id: string,
    session: string,
    digest: string,
    scope: JournalDispatchScope,
  ): Receipt | undefined {
    const saved = this.find(id);
    if (!saved) return;
    assertRecallMatches(saved, session, digest);
    if (isRetryableLegacyFailedEntry(saved)) return;
    const row = this.observed(id, saved);
    if (!row) return;
    assertRecallMatches(row, session, digest);
    if (isRetryableLegacyFailedEntry(row)) return;
    return resolveRecalledEntry(row, {
      recalledId: id,
      caller: callerContextFromScope(id, scope),
      liveOwner:
        row.state === 'submitted' &&
        isLiveSqliteSubmittedOwner({
          id,
          session: row.session,
          inFlightSessionOps: this.inFlightSessionOps,
          isActive: this.isActive,
        }),
    });
  }

  private claimSend(id: string, session: string, digest: string, scope: JournalDispatchScope) {
    return sqliteClaimSendForDispatch(
      this.db,
      (work) => this.transaction(work),
      this.sessionCredentials,
      (key) => this.find(key),
      id,
      session,
      digest,
      scope,
    );
  }

  async dispatch(
    session: string,
    text: string,
    id: string,
    send: () => Promise<Receipt>,
    scope: JournalDispatchScope,
  ): Promise<Receipt> {
    const digest = computeDispatchDigest(text, scope);
    const saved = this.recall(id, session, digest, scope);
    if (saved) return saved;

    const caller = callerContextFromScope(id, scope);
    const lock = this.trySessionLock(session);
    if (!lock) {
      throw resolveContendedDispatchError({
        inProcessActive: this.inFlightSessionOps.get(session),
        persistedActive: querySqliteVerifiedActiveSend(this.db, session, this.isActive),
        requestId: id,
        digest,
        caller,
      });
    }
    let inFlightSnapshot: ActiveSendSnapshot | undefined;
    try {
      const settled = this.settleUnowned(session);
      if (settled.length) this.notifyReconciled(settled);
      const activeOther = querySqliteVerifiedActiveSend(this.db, session, this.isActive, id);
      if (activeOther) throw buildSendInProgressError(activeOther, caller);
      let claimToken = this.claimSend(id, session, digest, scope);
      if (!claimToken) {
        const recalled = this.recall(id, session, digest, scope);
        if (recalled) return recalled;
        claimToken = this.claimSend(id, session, digest, scope);
        if (!claimToken) {
          throw buildSendInProgressError(
            querySqliteVerifiedActiveSend(this.db, session, this.isActive, id),
            caller,
          );
        }
      }
      // Publish in-flight snapshot ONLY after claimSend() durably claims this operation.
      inFlightSnapshot = createInFlightSnapshot(id, digest, scope);
      this.inFlightSessionOps.set(session, inFlightSnapshot);
      return await deliverClaimedOperation(this, id, send, scope, claimToken);
    } finally {
      if (inFlightSnapshot && this.inFlightSessionOps.get(session) === inFlightSnapshot) {
        this.inFlightSessionOps.delete(session);
      }
      lock.close();
    }
  }

  hasActiveSend(session: string): boolean {
    const lock = this.trySessionLock(session);
    if (!lock) return true;
    let settled: ReconciledOperationEvent[] = [];
    let active = false;
    try {
      settled = this.settleUnowned(session);
      active = Boolean(
        this.db
          .prepare("SELECT 1 FROM sends WHERE session=? AND state='submitted' LIMIT 1")
          .get(session),
      );
    } finally {
      lock.close();
    }
    if (settled.length) this.notifyReconciled(settled);
    return active;
  }

  hasOperation(requestId: string) {
    return !!this.db.prepare('SELECT 1 FROM sends WHERE id=?').get(requestId);
  }

  operation(requestId: string, authorize?: (session: string, cwd: string) => void): Operation {
    return resolveOperationSync(
      requestId,
      (id) => this.find(id),
      (id, row) => this.observed(id, row),
      authorize,
    );
  }

  async operationAsync(
    requestId: string,
    authorize?: (session: string, cwd: string) => MaybePromise<void>,
  ): Promise<Operation> {
    return resolveOperationAsync(
      requestId,
      (id) => this.find(id),
      (id, row) => this.observed(id, row),
      authorize,
    );
  }

  attentionDismissalState(scope = 'admin'): {
    dismissals: Record<string, string>;
    revision: number;
  } {
    const dismissalsRow = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get(attentionDismissalsKey(scope)) as { value?: string } | undefined;
    const revRow = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get(attentionDismissalsRevisionKey(scope)) as { value?: string } | undefined;
    return {
      dismissals: parseAttentionDismissals(dismissalsRow?.value),
      revision: parseAttentionDismissalsRevision(revRow?.value),
    };
  }

  attentionDismissals(scope = 'admin'): Record<string, string> {
    return this.attentionDismissalState(scope).dismissals;
  }

  private mutateAttentionDismissals(
    scope: string,
    mutate: (current: Record<string, string>) => Record<string, string>,
  ): { dismissals: Record<string, string>; revision: number } {
    const key = attentionDismissalsKey(scope);
    const revKey = attentionDismissalsRevisionKey(scope);
    const upsertStmt = this.db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.attentionDismissalState(scope);
      const next = mutate(current.dismissals);
      const nextRev = current.revision + 1;
      upsertStmt.run(key, JSON.stringify(next));
      upsertStmt.run(revKey, String(nextRev));
      this.db.exec('COMMIT');
      return { dismissals: next, revision: nextRev };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  dismissAttentionState(
    items: readonly { sessionId: string; updatedAt: string }[],
    scope = 'admin',
  ): { dismissals: Record<string, string>; revision: number } {
    return this.mutateAttentionDismissals(scope, (current) =>
      mergeAttentionDismissals(current, items),
    );
  }

  dismissAttention(
    items: readonly { sessionId: string; updatedAt: string }[],
    scope = 'admin',
  ): Record<string, string> {
    return this.dismissAttentionState(items, scope).dismissals;
  }

  restoreAttentionState(
    sessionIds?: readonly string[],
    scope = 'admin',
  ): { dismissals: Record<string, string>; revision: number } {
    return this.mutateAttentionDismissals(scope, (current) =>
      removeAttentionDismissals(current, sessionIds),
    );
  }

  restoreAttention(sessionIds?: readonly string[], scope = 'admin'): Record<string, string> {
    return this.restoreAttentionState(sessionIds, scope).dismissals;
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
    this.inputBindingMaintenance.stop();
    this.lockPruner.stop();
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL checkpoint during shutdown.
    }
    this.db.close();
  }
}
