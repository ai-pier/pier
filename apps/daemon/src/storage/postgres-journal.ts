import {
  deliverClaimedOperation,
  SessionMcpCredentials,
  type SessionCredentialRecord,
} from '../journal.ts';
import type { BrokerBindingMutation } from '../runtime-broker-protocol.ts';
import type { Operation, PierMcpAccess, Receipt, SessionMcpProvider } from '@ai-pier/core';
import { isPermissionModeWithinCeiling, PierError } from '@ai-pier/core';
import { accessTokenKey } from '@ai-pier/core/local';
import {
  assertRecallMatches,
  attentionDismissalsKey,
  computeDispatchDigest,
  evaluatePermissionLockTransition,
  formatJournalOperation,
  generateOpaqueToken,
  journalOperationChannel,
  mapSessionIsolationRow,
  mergeAttentionDismissals,
  normalizeSessionIsolationInput,
  normalizeSessionTitleInput,
  parseAttentionDismissals,
  removeAttentionDismissals,
  resolveRecalledEntry,
  UNCONFIRMED_DELIVERY_ERROR,
  validatePermissionLockInput,
  type JournalSendEntry,
} from './journal-logic.ts';
import { PostgresJournalAccess } from './postgres-journal-access.ts';
import { advisoryLockKey, type PostgresTableNames } from './postgres-schema.ts';
import type { PgRunner } from './postgres.ts';
import type {
  JournalDispatchScope,
  JournalStorage,
  MaybePromise,
  OperationOutcome,
  PendingOperationSecurity,
  PendingSessionCreated,
  ReconciledOperationEvent,
  RuntimeBindings,
  SessionIsolationMetadata,
  SessionPermissionLock,
  SessionProvidersHandle,
  SetSessionIsolationInput,
  SqlExecutor,
} from './types.ts';

export class PostgresJournalStorage extends PostgresJournalAccess implements JournalStorage {
  readonly directory: string;
  private credentials!: SessionMcpCredentials;
  get sessionCredentials() {
    return this.credentials;
  }
  private _token?: string;
  private isActive?: (requestId: string) => boolean;
  private readonly pendingCreatedListeners = new Set<() => void>();
  private readonly operationReconciledListeners = new Set<
    (event: ReconciledOperationEvent) => void
  >();
  private readonly activeSessionLocks = new Set<string>();
  private readonly mcpCache = new Map<string, PierMcpAccess>();
  private readonly providerCache = new Map<string, string>();
  private readonly pendingWriteThrough = new Set<Promise<void>>();

  constructor(runner: PgRunner, tables: PostgresTableNames, directory: string) {
    super(runner, tables);
    this.directory = directory;
  }

  get token(): string {
    if (!this._token) {
      throw new Error('PostgresJournalStorage has not been initialized; call await storage.init()');
    }
    return this._token;
  }

  async init(): Promise<void> {
    await this.runner.query(
      `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
      [accessTokenKey, generateOpaqueToken()],
    );
    const tokenRes = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1`,
      [accessTokenKey],
    );
    const token = tokenRes.rows[0]?.value;
    if (!token) throw new Error('Failed to load stored master access token from PostgreSQL');
    this._token = token;

    await this.initializePassword();
    await this.preloadRuntimeMaps();
  }

  private async preloadRuntimeMaps(): Promise<void> {
    const mcpRes = await this.runner.query<{
      source: string;
      native_id: string;
      access: PierMcpAccess;
    }>(`SELECT source, native_id, access FROM ${this.tables.sessionMcp}`);
    const providerRes = await this.runner.query<{
      source: string;
      native_id: string;
      provider_id: string;
    }>(`SELECT source, native_id, provider_id FROM ${this.tables.sessionProviders}`);
    const restricted = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.journalSettings} WHERE key LIKE 'mcp-session:%'`,
    );
    this.credentials = new SessionMcpCredentials(
      this.token,
      restricted.rows,
      async (key, value) => {
        await this.runner.query(
          `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [key, value],
        );
      },
    );
    this.mcpCache.clear();
    for (const row of mcpRes.rows) {
      this.mcpCache.set(`${row.source}\0${row.native_id}`, row.access);
    }
    this.providerCache.clear();
    for (const row of providerRes.rows) {
      this.providerCache.set(`${row.source}\0${row.native_id}`, row.provider_id);
    }
  }

  private trackWriteThrough(work: Promise<unknown>): void {
    const tracked = work.then(
      () => undefined,
      () => undefined,
    );
    this.pendingWriteThrough.add(tracked);
    void tracked.finally(() => {
      this.pendingWriteThrough.delete(tracked);
    });
  }

  async flushPendingWrites(): Promise<void> {
    if (this.pendingWriteThrough.size === 0) return;
    await Promise.allSettled([...this.pendingWriteThrough]);
  }

  async runtimeBindings(): Promise<RuntimeBindings> {
    return this.sessionCredentials.runtimeBindings(this.mcpCache, this.providerCache);
  }

  async applyRuntimeBinding(mutation: BrokerBindingMutation): Promise<void> {
    const { source, nativeId } = mutation;
    if (mutation.type === 'provider.remember') {
      await this.rememberProvider(source, nativeId, mutation.providerId);
    } else if (!(await this.sessionCredentials.rememberBroker(mutation))) {
      await this.rememberMcp(source, nativeId, mutation.access);
    }
  }

  private rememberMcp(source: string, nativeId: string, access: PierMcpAccess) {
    this.mcpCache.set(`${source}\0${nativeId}`, access);
    return this.runner.query(
      `INSERT INTO ${this.tables.sessionMcp} (source, native_id, access)
       VALUES ($1, $2, $3)
       ON CONFLICT (source, native_id) DO UPDATE SET access = EXCLUDED.access`,
      [source, nativeId, access],
    );
  }

  sessionMcp(source: string, servers: SessionMcpProvider['servers']): SessionMcpProvider {
    return this.sessionCredentials.wrap(source, {
      servers,
      access: (nativeId) => this.mcpCache.get(`${source}\0${nativeId}`),
      remember: (nativeId, access) => {
        this.trackWriteThrough(this.rememberMcp(source, nativeId, access));
      },
    });
  }

  private rememberProvider(source: string, nativeId: string, providerId: string) {
    const key = `${source}\0${nativeId}`;
    if (!providerId || providerId === 'native') {
      this.providerCache.delete(key);
      return this.runner.query(
        `DELETE FROM ${this.tables.sessionProviders} WHERE source = $1 AND native_id = $2`,
        [source, nativeId],
      );
    }
    this.providerCache.set(key, providerId);
    return this.runner.query(
      `INSERT INTO ${this.tables.sessionProviders} (source, native_id, provider_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (source, native_id) DO UPDATE SET provider_id = EXCLUDED.provider_id`,
      [source, nativeId, providerId],
    );
  }

  sessionProviders(source: string): SessionProvidersHandle {
    return {
      assigned: (nativeId) => this.providerCache.get(`${source}\0${nativeId}`),
      remember: (nativeId, providerId) => {
        this.trackWriteThrough(this.rememberProvider(source, nativeId, providerId));
      },
    };
  }

  async rememberSessionPermissionMode(sessionId: string, mode: string): Promise<void> {
    return this.runner.transaction((tx) => this.rememberPermission(tx, sessionId, mode));
  }

  private async rememberPermission(tx: SqlExecutor, sessionId: string, mode: string) {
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

  private async lockPermission(tx: SqlExecutor, sessionId: string, maxPermissionMode: string) {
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

  private async findSend(id: string): Promise<JournalSendEntry | undefined> {
    const res = await this.runner.query<JournalSendEntry & Record<string, unknown>>(
      `SELECT session, digest, state, result, cwd, kind, created FROM ${this.tables.sends} WHERE id = $1`,
      [id],
    );
    return res.rows[0];
  }

  private async lockSendSessionInTx(session: string, tx: SqlExecutor): Promise<void> {
    const lockKey = advisoryLockKey(`ai-pier:send-lock:${this.tables.schema}`, session);
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
  }

  setActiveOperationProbe(probe: (requestId: string) => boolean) {
    this.isActive = probe;
  }

  async savePendingOperationSecurity(requestId: string, meta: PendingOperationSecurity) {
    await this.runner.query(
      `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO NOTHING`,
      ['op-meta:' + requestId, JSON.stringify(meta)],
    );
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

  async listPendingSessionCreated(): Promise<PendingSessionCreated[]> {
    const res = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.journalSettings} WHERE key LIKE 'op-created:%'`,
    );
    const items: PendingSessionCreated[] = [];
    for (const row of res.rows) {
      try {
        items.push(JSON.parse(row.value) as PendingSessionCreated);
      } catch {
        /* Ignore malformed leftover entry. */
      }
    }
    return items;
  }

  async clearPendingSessionCreated(requestId: string): Promise<void> {
    await this.runner.query(`DELETE FROM ${this.tables.journalSettings} WHERE key = $1`, [
      'op-created:' + requestId,
    ]);
  }

  async reconcileOperation(
    requestId: string,
    outcome: OperationOutcome,
    options?: { notifyPendingCreated?: boolean },
  ): Promise<boolean> {
    let credential: SessionCredentialRecord | undefined;
    let queuedCreated = false;
    let reconciled: { sessionId: string; kind: Operation['kind'] } | undefined;
    const changed = await this.runner.transaction(async (tx) => {
      const result = outcome.state === 'completed' ? outcome.receipt : outcome.error;
      const send = await tx.query<{ session: string; kind: Operation['kind'] }>(
        `UPDATE ${this.tables.sends} SET state = $1, result = $2
         WHERE id = $3 AND state IN ('submitted', 'unknown') AND state <> $1
         RETURNING session, kind`,
        [outcome.state, JSON.stringify(result), requestId],
      );
      if (!send.rows.length) return false;
      reconciled = { sessionId: send.rows[0].session, kind: send.rows[0].kind };
      const session = outcome.state === 'completed' ? outcome.receipt.sessionId : undefined;
      credential = this.sessionCredentials.settlement(requestId, session);
      if (credential) {
        await tx.query(`UPDATE ${this.tables.journalSettings} SET value = $1 WHERE key = $2`, [
          JSON.stringify(credential),
          'mcp-session:' + requestId,
        ]);
      }
      if (outcome.state !== 'unknown') {
        const pending = await tx.query<{ value: string }>(
          `DELETE FROM ${this.tables.journalSettings} WHERE key = $1 RETURNING value`,
          ['op-meta:' + requestId],
        );
        if (outcome.state === 'completed' && pending.rows.length) {
          const meta: PendingOperationSecurity = JSON.parse(pending.rows[0].value);
          if (session && meta.maxPermissionMode)
            await this.lockPermission(tx, session, meta.maxPermissionMode);
          if (meta.permissionMode)
            await this.rememberPermission(tx, session ?? send.rows[0].session, meta.permissionMode);
          if (session && meta.isolation)
            await this.setSessionIsolation(session, meta.isolation, tx);
          if (session && meta.sessionCreated) {
            await tx.query(
              `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
              [
                'op-created:' + requestId,
                JSON.stringify({ ...meta.sessionCreated, sessionId: session }),
              ],
            );
            queuedCreated = true;
          }
        }
      }
      return true;
    });
    if (credential) this.sessionCredentials.index(credential);
    if (queuedCreated && options?.notifyPendingCreated) {
      for (const listener of [...this.pendingCreatedListeners]) listener();
    }
    if (changed && reconciled && options?.notifyPendingCreated) {
      const event: ReconciledOperationEvent = {
        requestId,
        sessionId: reconciled.sessionId,
        kind: reconciled.kind,
        outcome,
      };
      for (const listener of [...this.operationReconciledListeners]) listener(event);
    }
    return changed;
  }

  private async settleUnowned(session: string, executor: SqlExecutor): Promise<void> {
    const pending = await executor.query<{ id: string }>(
      `SELECT id FROM ${this.tables.sends} WHERE session = $1 AND state = 'submitted'`,
      [session],
    );
    for (const { id } of pending.rows) {
      if (this.isActive?.(id)) continue;
      const update = await executor.query(
        `UPDATE ${this.tables.sends} SET state = 'unknown', result = $1
         WHERE id = $2 AND state = 'submitted' RETURNING id`,
        [JSON.stringify(UNCONFIRMED_DELIVERY_ERROR), id],
      );
      if (!update.rows.length) continue;
      journalOperationChannel.publish({
        session,
        operationId: id,
        state: 'unknown',
        reason: 'released_without_receipt',
      });
    }
  }

  private async observed(id: string, row: JournalSendEntry): Promise<JournalSendEntry> {
    if (row.state !== 'submitted' || this.activeSessionLocks.has(row.session)) return row;
    await this.runner.transaction(async (tx) => {
      await this.lockSendSessionInTx(row.session, tx);
      await this.settleUnowned(row.session, tx);
    });
    return (await this.findSend(id))!;
  }

  private async recall(id: string, session: string, digest: string): Promise<Receipt | undefined> {
    const saved = await this.findSend(id);
    if (!saved) return undefined;
    assertRecallMatches(saved, session, digest);
    const row = await this.observed(id, saved);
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
    const saved = await this.recall(id, session, digest);
    if (saved) return saved;
    if (this.activeSessionLocks.has(session)) {
      throw new PierError('send_in_progress', '这段会话正在处理另一次操作', 409);
    }

    this.activeSessionLocks.add(session);
    try {
      const claimed = await this.runner.transaction(async (tx) => {
        await this.lockSendSessionInTx(session, tx);
        await this.settleUnowned(session, tx);
        const activeOther = await tx.query<{ id: string }>(
          `SELECT id FROM ${this.tables.sends}
            WHERE session = $1 AND state = 'submitted' AND id <> $2
            LIMIT 1`,
          [session, id],
        );
        if (activeOther.rows.length > 0) {
          throw new PierError('send_in_progress', '这段会话正在处理另一次操作', 409);
        }
        const claim = await tx.query<{ id: string }>(
          `INSERT INTO ${this.tables.sends} (id, session, cwd, kind, digest, state, created)
           VALUES ($1, $2, $3, $4, $5, 'submitted', $6)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [id, session, scope.cwd, scope.kind, digest, new Date().toISOString()],
        );
        return claim.rows.length > 0;
      });
      if (!claimed) {
        return (await this.recall(id, session, digest))!;
      }

      // Execute `send()` outside any DB transaction/checked-out client so slow agent RPCs
      // never starve the PostgreSQL connection pool.
      return await deliverClaimedOperation(this, id, send, scope);
    } finally {
      this.activeSessionLocks.delete(session);
    }
  }

  async hasOperation(requestId: string): Promise<boolean> {
    const res = await this.runner.query<{ ok: number }>(
      `SELECT 1 AS ok FROM ${this.tables.sends} WHERE id = $1`,
      [requestId],
    );
    return res.rows.length > 0;
  }

  async operation(
    requestId: string,
    authorize?: (session: string, cwd: string) => MaybePromise<void>,
  ): Promise<Operation> {
    const saved = await this.findSend(requestId);
    if (!saved) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    await authorize?.(saved.session, saved.cwd);
    const row = await this.observed(requestId, saved);
    return formatJournalOperation(requestId, row);
  }

  async attentionDismissals(scope = 'admin'): Promise<Record<string, string>> {
    const res = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1`,
      [attentionDismissalsKey(scope)],
    );
    return parseAttentionDismissals(res.rows[0]?.value);
  }

  private async updateAttentionDismissals(
    scope: string,
    mutate: (current: Record<string, string>) => Record<string, string>,
  ): Promise<Record<string, string>> {
    const key = attentionDismissalsKey(scope);
    return this.runner.transaction(async (tx) => {
      const res = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1 FOR UPDATE`,
        [key],
      );
      const next = mutate(parseAttentionDismissals(res.rows[0]?.value));
      await tx.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, JSON.stringify(next)],
      );
      return next;
    });
  }

  dismissAttention(
    items: readonly { sessionId: string; updatedAt: string }[],
    scope = 'admin',
  ): Promise<Record<string, string>> {
    return this.updateAttentionDismissals(scope, (current) =>
      mergeAttentionDismissals(current, items),
    );
  }

  restoreAttention(
    sessionIds?: readonly string[],
    scope = 'admin',
  ): Promise<Record<string, string>> {
    return this.updateAttentionDismissals(scope, (current) =>
      removeAttentionDismissals(current, sessionIds),
    );
  }

  async ping(): Promise<boolean> {
    return this.runner.ping();
  }

  async close(): Promise<void> {
    await this.flushPendingWrites();
  }
}
