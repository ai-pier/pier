import { deliverClaimedOperation } from '../journal.ts';
import type { BrokerBindingMutation } from '../runtime-broker-protocol.ts';
import {
  explicitSessionProvider,
  encodeSessionQuotaScope,
  decodeSessionQuotaScope,
} from './session-provider-provenance.ts';
import { SessionMcpCredentials, type SessionCredentialRecord } from './session-mcp-credentials.ts';
import type {
  Operation,
  PierMcpAccess,
  Receipt,
  SessionMcpProvider,
  LocalQuotaScope,
} from '@ai-pier/core';
import { PierError } from '@ai-pier/core';
import { accessTokenKey } from '@ai-pier/core/local';
import {
  assertRecallMatches,
  attentionDismissalsKey,
  attentionDismissalsRevisionKey,
  computeDispatchDigest,
  generateOpaqueToken,
  isRetryableLegacyFailedEntry,
  journalOperationChannel,
  mergeAttentionDismissals,
  parseAttentionDismissals,
  parseAttentionDismissalsRevision,
  removeAttentionDismissals,
  resolveRecalledEntry,
  UNCONFIRMED_DELIVERY_ERROR,
  type JournalSendEntry,
} from './journal-logic.ts';
import {
  pgClaimSendForDispatch,
  pgReleaseTransientClaim,
  resolveOperationAsync,
} from './journal-claim.ts';
import {
  buildSendInProgressError,
  callerContextFromScope,
  createInFlightSnapshot,
  isLivePostgresSubmittedOwner,
  queryPostgresActiveSend,
  resolveContendedDispatchError,
  type ActiveSendSnapshot,
} from './send-in-progress.ts';
import { advisoryLockKey, type PostgresTableNames } from './postgres-schema.ts';
import type { PgRunner } from './postgres.ts';
import {
  JournalLeaseOwner,
  releaseJournalSendLease,
  renewJournalSendLease,
  type JournalLeaseOptions,
} from './postgres-journal-lease.ts';
import type {
  JournalDispatchScope,
  JournalStorage,
  MaybePromise,
  OperationOutcome,
  PendingOperationSecurity,
  PendingSessionCreated,
  ReconciledOperationEvent,
  RuntimeBindings,
  SessionProvidersHandle,
  SqlExecutor,
} from './types.ts';
import {
  encodePendingSecurity,
  parsePendingSecurity,
  pendingPermissionOptions,
} from './permission-revision.ts';
import { PostgresWorkspacePermissionSettings } from './postgres-workspace-permissions.ts';
import { PostgresJournalSessions } from './postgres-journal-sessions.ts';
import { PostgresSessionQueueStore } from './postgres-session-queue.ts';
import type { SessionQueueStore } from '../session-queue-types.ts';
import { PostgresSessionReadCursorStore } from './postgres-read-cursors.ts';
import type { SessionReadCursorStore } from './read-cursors.ts';
import { PostgresPluginStateStore } from './postgres-plugin-state.ts';
import type { PluginStateStore } from './plugin-state-store.ts';

export class PostgresJournalStorage extends PostgresJournalSessions implements JournalStorage {
  readonly directory: string;
  readonly workspacePermissionSettings: PostgresWorkspacePermissionSettings;
  readonly sessionQueue: SessionQueueStore;
  readonly readCursors: SessionReadCursorStore;
  readonly pluginState: PluginStateStore;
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
  private readonly inFlightSessionOps = new Map<string, ActiveSendSnapshot>();
  private readonly mcpCache = new Map<string, PierMcpAccess>();
  private readonly providerCache = new Map<string, string>();
  private readonly providerScopeCache = new Map<string, LocalQuotaScope>();
  private readonly providerWriteQueues = new Map<string, Promise<void>>();
  private readonly pendingWriteThrough = new Set<Promise<void>>();
  private readonly writeThroughErrors: unknown[] = [];
  private readonly leaseOwner: JournalLeaseOwner;
  private readonly leaseErrors: unknown[] = [];

  constructor(
    runner: PgRunner,
    tables: PostgresTableNames,
    directory: string,
    leaseOptions?: JournalLeaseOptions,
  ) {
    super(runner, tables);
    this.directory = directory;
    this.workspacePermissionSettings = new PostgresWorkspacePermissionSettings(runner, tables);
    this.sessionQueue = new PostgresSessionQueueStore(runner, tables);
    this.readCursors = new PostgresSessionReadCursorStore(runner, tables);
    this.pluginState = new PostgresPluginStateStore(runner, tables);
    this.leaseOwner = new JournalLeaseOwner(leaseOptions);
  }

  get token(): string {
    if (!this._token) {
      throw new Error('PostgresJournalStorage has not been initialized; call await storage.init()');
    }
    return this._token;
  }

  async init(): Promise<void> {
    await this.workspacePermissionSettings.init(this.directory);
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
      quota_scope: string | null;
    }>(`SELECT source, native_id, provider_id, quota_scope FROM ${this.tables.sessionProviders}`);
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
    this.providerScopeCache.clear();
    for (const row of providerRes.rows) {
      this.providerCache.set(`${row.source}\0${row.native_id}`, row.provider_id);
      const scope = decodeSessionQuotaScope(row.quota_scope);
      if (scope) this.providerScopeCache.set(`${row.source}\0${row.native_id}`, scope);
    }
  }

  private trackWriteThrough(work: Promise<unknown>): void {
    const tracked = work.then(
      () => undefined,
      (error: unknown) => {
        this.writeThroughErrors.push(error);
      },
    );
    this.pendingWriteThrough.add(tracked);
    void tracked.finally(() => {
      this.pendingWriteThrough.delete(tracked);
    });
  }

  async flushPendingWrites(): Promise<void> {
    await Promise.all([...this.pendingWriteThrough]);
    const errors = [...this.writeThroughErrors.splice(0), ...this.leaseErrors.splice(0)];
    if (errors.length)
      throw new AggregateError(errors, 'Failed to persist PostgreSQL journal state');
  }

  async runtimeBindings(): Promise<RuntimeBindings> {
    return this.sessionCredentials.runtimeBindings(
      this.mcpCache,
      this.providerCache,
      this.providerScopeCache,
    );
  }

  async applyRuntimeBinding(mutation: BrokerBindingMutation): Promise<void> {
    const { source, nativeId } = mutation;
    if (mutation.type === 'provider.remember') {
      await this.sessionProviders(source).remember(nativeId, mutation.providerId, mutation.scope);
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

  sessionProviders(source: string): SessionProvidersHandle {
    return {
      assigned: (nativeId) => this.providerCache.get(`${source}\0${nativeId}`),
      scope: (nativeId) => {
        const scope = this.providerScopeCache.get(`${source}\0${nativeId}`);
        return scope ? { ...scope } : undefined;
      },
      remember: (nativeId, providerId, scope) => {
        const key = `${source}\0${nativeId}`;
        const explicit = explicitSessionProvider(providerId);
        const encodedScope = encodeSessionQuotaScope(scope);
        const storedScope = decodeSessionQuotaScope(encodedScope);
        if (storedScope) this.providerScopeCache.set(key, storedScope);
        else this.providerScopeCache.delete(key);
        this.providerCache.set(key, explicit);
        // The synchronous runtime facade updates memory immediately, but durable facts must
        // retain producer order even when the PG driver uses multiple connections.
        const previous = this.providerWriteQueues.get(key) ?? Promise.resolve();
        const write = previous.then(async () => {
          await this.runner.query(
            `INSERT INTO ${this.tables.sessionProviders} (source, native_id, provider_id, quota_scope)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (source, native_id) DO UPDATE SET provider_id = EXCLUDED.provider_id, quota_scope = EXCLUDED.quota_scope`,
            [source, nativeId, explicit, encodedScope],
          );
        });
        this.providerWriteQueues.set(key, write);
        this.trackWriteThrough(write);
        const removeQueue = () => {
          if (this.providerWriteQueues.get(key) === write) this.providerWriteQueues.delete(key);
        };
        void write.then(removeQueue, removeQueue);
        return write;
      },
    };
  }

  private async findSend(id: string): Promise<JournalSendEntry | undefined> {
    const res = await this.runner.query<JournalSendEntry & Record<string, unknown>>(
      `SELECT session, digest, state, result, cwd, kind, created, claim_token, delivery_mode, principal_id, owner_instance_id, lease_expires_at FROM ${this.tables.sends} WHERE id = $1`,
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
    const key = 'op-meta:' + requestId;
    await this.runner.transaction(async (tx) => {
      const existing = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1 FOR UPDATE`,
        [key],
      );
      await tx.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, encodePendingSecurity(existing.rows[0]?.value, meta)],
      );
    });
  }

  onPendingSessionCreated(listener: () => void): () => void {
    this.pendingCreatedListeners.add(listener);
    return () => {
      this.pendingCreatedListeners.delete(listener);
    };
  }

  async applyPendingOperationSecurity(
    requestId: string,
    sessionId: string,
    options?: { queueSessionCreated?: boolean },
  ): Promise<boolean> {
    const key = 'op-meta:' + requestId;
    const queueSessionCreated = options?.queueSessionCreated !== false;
    let queuedCreated = false;
    const changed = await this.runner.transaction(async (tx) => {
      const pending = await tx.query<{ value: string }>(
        `DELETE FROM ${this.tables.journalSettings} WHERE key = $1 RETURNING value`,
        [key],
      );
      if (!pending.rows.length) return false;
      const meta = parsePendingSecurity(pending.rows[0].value);
      if (meta.maxPermissionMode) await this.lockPermission(tx, sessionId, meta.maxPermissionMode);
      if (meta.permissionMode && meta.persistPermission === true)
        await this.rememberPermission(
          tx,
          sessionId,
          meta.permissionMode,
          pendingPermissionOptions(meta),
        );
      if (meta.isolation) await this.setSessionIsolation(sessionId, meta.isolation, tx);
      if (queueSessionCreated && meta.sessionCreated) {
        await tx.query(
          `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          ['op-created:' + requestId, JSON.stringify({ ...meta.sessionCreated, sessionId })],
        );
        queuedCreated = true;
      }
      return true;
    });
    if (changed && queuedCreated)
      for (const listener of [...this.pendingCreatedListeners]) listener();
    return changed;
  }

  async clearPendingOperationSecurity(requestId: string): Promise<boolean> {
    const res = await this.runner.query(
      `DELETE FROM ${this.tables.journalSettings} WHERE key = $1`,
      ['op-meta:' + requestId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** Atomically release an undelivered `submitted` claim matching its non-empty claimToken. */
  async releaseTransientClaim(requestId: string, claimToken: string): Promise<boolean> {
    return pgReleaseTransientClaim(
      (fn) => this.runner.transaction(fn),
      this.tables,
      this.sessionCredentials,
      requestId,
      claimToken,
    );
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
    let reconciled:
      | {
          sessionId: string;
          kind: Operation['kind'];
          humanSend?: PendingOperationSecurity['humanSend'];
        }
      | undefined;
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
      const pending =
        outcome.state !== 'unknown'
          ? await tx.query<{ value: string }>(
              `DELETE FROM ${this.tables.journalSettings} WHERE key = $1 RETURNING value`,
              ['op-meta:' + requestId],
            )
          : await tx.query<{ value: string }>(
              `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1`,
              ['op-meta:' + requestId],
            );
      if (pending.rows.length) {
        const meta = parsePendingSecurity(pending.rows[0].value);
        reconciled.humanSend = meta.humanSend;
        if (outcome.state === 'completed') {
          if (session && meta.maxPermissionMode)
            await this.lockPermission(tx, session, meta.maxPermissionMode);
          if (meta.permissionMode && meta.persistPermission === true)
            await this.rememberPermission(
              tx,
              session ?? send.rows[0].session,
              meta.permissionMode,
              pendingPermissionOptions(meta),
            );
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
        ...(reconciled.humanSend && { humanSend: reconciled.humanSend }),
      };
      for (const listener of [...this.operationReconciledListeners]) listener(event);
    }
    return changed;
  }

  private notifyExpiredLeaseReconciled(settled: ReconciledOperationEvent[]): void {
    for (const event of settled) {
      for (const listener of [...this.operationReconciledListeners]) listener(event);
    }
  }

  private async settleUnowned(
    session: string,
    executor: SqlExecutor,
  ): Promise<ReconciledOperationEvent[]> {
    // Reclaimable when legacy/lease-less, lease expired, or owned by this same instance
    // (whose local activeSessionLocks / isActive probe is authoritative); live peers stay protected.
    const now = Date.now();
    const owner = this.leaseOwner.instanceId;
    const pending = await executor.query<{ id: string; kind: string }>(
      `SELECT id, kind FROM ${this.tables.sends}
        WHERE session = $1 AND state = 'submitted'
          AND (owner_instance_id IS NULL OR owner_instance_id = $3 OR lease_expires_at IS NULL OR lease_expires_at < $2)`,
      [session, now, owner],
    );
    const settled: ReconciledOperationEvent[] = [];
    for (const { id, kind } of pending.rows) {
      if (this.isActive?.(id)) continue;
      const update = await executor.query(
        `UPDATE ${this.tables.sends} SET state = 'unknown', result = $1
         WHERE id = $2 AND state = 'submitted'
           AND (owner_instance_id IS NULL OR owner_instance_id = $4 OR lease_expires_at IS NULL OR lease_expires_at < $3)
         RETURNING id`,
        [JSON.stringify(UNCONFIRMED_DELIVERY_ERROR), id, now, owner],
      );
      if (!update.rows.length) continue;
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

  private async observed(id: string, row: JournalSendEntry): Promise<JournalSendEntry | undefined> {
    if (row.state !== 'submitted' || this.activeSessionLocks.has(row.session)) return row;
    let settled: ReconciledOperationEvent[] = [];
    await this.runner.transaction(async (tx) => {
      await this.lockSendSessionInTx(row.session, tx);
      settled = await this.settleUnowned(row.session, tx);
    });
    this.notifyExpiredLeaseReconciled(settled);
    return this.findSend(id);
  }

  private async recall(
    id: string,
    session: string,
    digest: string,
    scope: JournalDispatchScope,
  ): Promise<Receipt | undefined> {
    const saved = await this.findSend(id);
    if (!saved) return undefined;
    assertRecallMatches(saved, session, digest);
    if (isRetryableLegacyFailedEntry(saved)) return undefined;
    const row = await this.observed(id, saved);
    if (!row) return undefined;
    assertRecallMatches(row, session, digest);
    if (isRetryableLegacyFailedEntry(row)) return undefined;
    return resolveRecalledEntry(row, {
      recalledId: id,
      caller: callerContextFromScope(id, scope),
      liveOwner:
        row.state === 'submitted' &&
        isLivePostgresSubmittedOwner({
          id,
          row,
          localInstanceId: this.leaseOwner.instanceId,
          inFlightSessionOps: this.inFlightSessionOps,
          isActive: this.isActive,
        }),
    });
  }

  private async tryClaimInTx(
    id: string,
    session: string,
    digest: string,
    scope: JournalDispatchScope,
  ): Promise<string | undefined> {
    let releasedCredential = false;
    let settled: ReconciledOperationEvent[] = [];
    const caller = callerContextFromScope(id, scope);
    const claimToken = await this.runner.transaction(async (tx) => {
      await this.lockSendSessionInTx(session, tx);
      settled = await this.settleUnowned(session, tx);
      const activeOther = await queryPostgresActiveSend(tx, this.tables.sends, session, {
        excludeId: id,
      });
      if (activeOther) throw buildSendInProgressError(activeOther, caller);
      const outcome = await pgClaimSendForDispatch(
        tx,
        this.tables,
        this.leaseOwner,
        this.sessionCredentials,
        id,
        session,
        digest,
        scope,
      );
      releasedCredential = outcome.releasedCredential;
      return outcome.claimToken;
    });
    if (claimToken && releasedCredential) {
      this.sessionCredentials.releasePending(id);
    }
    this.notifyExpiredLeaseReconciled(settled);
    return claimToken;
  }

  async dispatch(
    session: string,
    text: string,
    id: string,
    send: () => Promise<Receipt>,
    scope: JournalDispatchScope,
  ): Promise<Receipt> {
    const digest = computeDispatchDigest(text, scope);
    const saved = await this.recall(id, session, digest, scope);
    if (saved) return saved;
    const caller = callerContextFromScope(id, scope);
    if (this.activeSessionLocks.has(session)) {
      throw resolveContendedDispatchError({
        inProcessActive: this.inFlightSessionOps.get(session),
        persistedActive: await queryPostgresActiveSend(this.runner, this.tables.sends, session),
        requestId: id,
        digest,
        caller,
      });
    }

    this.activeSessionLocks.add(session);
    let inFlightSnapshot: ActiveSendSnapshot | undefined;
    let heartbeat: { stop(): void } | undefined;
    let ownsLease = false;
    try {
      let claimToken = await this.tryClaimInTx(id, session, digest, scope);
      if (!claimToken) {
        const recalled = await this.recall(id, session, digest, scope);
        if (recalled) return recalled;
        claimToken = await this.tryClaimInTx(id, session, digest, scope);
        if (!claimToken) {
          throw buildSendInProgressError(
            await queryPostgresActiveSend(this.runner, this.tables.sends, session, {
              excludeId: id,
            }),
            caller,
          );
        }
      }

      // Publish in-flight snapshot ONLY after tryClaimInTx() durably claims this operation.
      inFlightSnapshot = createInFlightSnapshot(id, digest, scope);
      this.inFlightSessionOps.set(session, inFlightSnapshot);
      ownsLease = true;
      heartbeat = this.leaseOwner.startHeartbeat(
        () => renewJournalSendLease(this.runner, this.tables.sends, this.leaseOwner, id),
        (error) => this.leaseErrors.push(error),
      );
      return await deliverClaimedOperation(this, id, send, scope, claimToken);
    } finally {
      heartbeat?.stop();
      if (ownsLease)
        await releaseJournalSendLease(this.runner, this.tables.sends, this.leaseOwner, id).catch(
          (error) => this.leaseErrors.push(error),
        );
      if (inFlightSnapshot && this.inFlightSessionOps.get(session) === inFlightSnapshot) {
        this.inFlightSessionOps.delete(session);
      }
      this.activeSessionLocks.delete(session);
    }
  }

  async hasActiveSend(session: string): Promise<boolean> {
    if (this.activeSessionLocks.has(session)) return true;
    let settled: ReconciledOperationEvent[] = [];
    const active = await this.runner.transaction(async (tx) => {
      await this.lockSendSessionInTx(session, tx);
      settled = await this.settleUnowned(session, tx);
      const res = await tx.query<{ ok: number }>(
        `SELECT 1 AS ok FROM ${this.tables.sends} WHERE session = $1 AND state = 'submitted' LIMIT 1`,
        [session],
      );
      return res.rows.length > 0;
    });
    this.notifyExpiredLeaseReconciled(settled);
    return active;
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
    return resolveOperationAsync(
      requestId,
      (id) => this.findSend(id),
      (id, row) => this.observed(id, row),
      authorize,
    );
  }

  async attentionDismissalState(
    scope = 'admin',
  ): Promise<{ dismissals: Record<string, string>; revision: number }> {
    const key = attentionDismissalsKey(scope);
    const revKey = attentionDismissalsRevisionKey(scope);
    const res = await this.runner.query<{ key: string; value: string }>(
      `SELECT key, value FROM ${this.tables.journalSettings} WHERE key = ANY($1::text[])`,
      [[key, revKey]],
    );
    let rawDismissals: string | undefined;
    let rawRevision: string | undefined;
    for (const row of res.rows) {
      if (row.key === key) rawDismissals = row.value;
      else if (row.key === revKey) rawRevision = row.value;
    }
    return {
      dismissals: parseAttentionDismissals(rawDismissals),
      revision: parseAttentionDismissalsRevision(rawRevision),
    };
  }

  async attentionDismissals(scope = 'admin'): Promise<Record<string, string>> {
    return (await this.attentionDismissalState(scope)).dismissals;
  }

  private async updateAttentionDismissals(
    scope: string,
    mutate: (current: Record<string, string>) => Record<string, string>,
  ): Promise<{ dismissals: Record<string, string>; revision: number }> {
    const key = attentionDismissalsKey(scope);
    const revKey = attentionDismissalsRevisionKey(scope);
    return this.runner.transaction(async (tx) => {
      // Ensure both rows exist before SELECT ... FOR UPDATE so concurrent first-writes
      // for a new principal serialize cleanly instead of overwriting each other.
      await tx.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value)
         VALUES ($1, '{}'), ($2, '0')
         ON CONFLICT (key) DO NOTHING`,
        [key, revKey],
      );
      const res = await tx.query<{ key: string; value: string }>(
        `SELECT key, value
         FROM ${this.tables.journalSettings}
         WHERE key = ANY($1::text[])
         ORDER BY key
         FOR UPDATE`,
        [[key, revKey]],
      );
      let rawDismissals: string | undefined;
      let rawRevision: string | undefined;
      for (const row of res.rows) {
        if (row.key === key) rawDismissals = row.value;
        else if (row.key === revKey) rawRevision = row.value;
      }
      const next = mutate(parseAttentionDismissals(rawDismissals));
      const nextRev = parseAttentionDismissalsRevision(rawRevision) + 1;
      await tx.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value)
         VALUES ($1, $2), ($3, $4)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, JSON.stringify(next), revKey, String(nextRev)],
      );
      return { dismissals: next, revision: nextRev };
    });
  }

  dismissAttentionState(
    items: readonly { sessionId: string; updatedAt: string }[],
    scope = 'admin',
  ): Promise<{ dismissals: Record<string, string>; revision: number }> {
    return this.updateAttentionDismissals(scope, (current) =>
      mergeAttentionDismissals(current, items),
    );
  }

  async dismissAttention(
    items: readonly { sessionId: string; updatedAt: string }[],
    scope = 'admin',
  ): Promise<Record<string, string>> {
    return (await this.dismissAttentionState(items, scope)).dismissals;
  }

  restoreAttentionState(
    sessionIds?: readonly string[],
    scope = 'admin',
  ): Promise<{ dismissals: Record<string, string>; revision: number }> {
    return this.updateAttentionDismissals(scope, (current) =>
      removeAttentionDismissals(current, sessionIds),
    );
  }

  async restoreAttention(
    sessionIds?: readonly string[],
    scope = 'admin',
  ): Promise<Record<string, string>> {
    return (await this.restoreAttentionState(sessionIds, scope)).dismissals;
  }

  async ping(): Promise<boolean> {
    return this.runner.ping();
  }

  async close(): Promise<void> {
    await this.flushPendingWrites();
  }
}
