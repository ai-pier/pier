import {
  explicitSessionProvider,
  encodeSessionQuotaScope,
  decodeSessionQuotaScope,
} from './session-provider-provenance.ts';
import { SessionMcpCredentials } from './session-mcp-credentials.ts';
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
  computeDispatchDigest,
  formatJournalOperation,
  generateOpaqueToken,
  journalOperationChannel,
  mergeAttentionDismissals,
  normalizeSendFailure,
  parseAttentionDismissals,
  removeAttentionDismissals,
  resolveRecalledEntry,
  UNCONFIRMED_DELIVERY_ERROR,
  type JournalSendEntry,
} from './journal-logic.ts';
import { advisoryLockKey, type PostgresTableNames } from './postgres-schema.ts';
import type { PgRunner } from './postgres.ts';
import type {
  JournalDispatchScope,
  JournalStorage,
  MaybePromise,
  SessionProvidersHandle,
  SqlExecutor,
} from './types.ts';
import { PostgresJournalSessions } from './postgres-journal-sessions.ts';

export class PostgresJournalStorage extends PostgresJournalSessions implements JournalStorage {
  readonly directory: string;
  private credentials!: SessionMcpCredentials;
  get sessionCredentials() {
    return this.credentials;
  }
  private _token?: string;
  private readonly activeSessionLocks = new Set<string>();
  private readonly mcpCache = new Map<string, PierMcpAccess>();
  private readonly providerCache = new Map<string, string>();
  private readonly providerScopeCache = new Map<string, LocalQuotaScope>();
  private readonly providerWriteQueues = new Map<string, Promise<void>>();
  private readonly pendingWriteThrough = new Set<Promise<void>>();
  private readonly writeThroughErrors: unknown[] = [];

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
    if (this.writeThroughErrors.length)
      throw new AggregateError(
        this.writeThroughErrors.splice(0),
        'Failed to persist runtime provenance',
      );
  }

  sessionMcp(source: string, servers: SessionMcpProvider['servers']): SessionMcpProvider {
    return this.sessionCredentials.wrap(source, {
      servers,
      access: (nativeId) => this.mcpCache.get(`${source}\0${nativeId}`),
      remember: (nativeId, access) => {
        this.mcpCache.set(`${source}\0${nativeId}`, access);
        this.trackWriteThrough(
          this.runner.query(
            `INSERT INTO ${this.tables.sessionMcp} (source, native_id, access)
             VALUES ($1, $2, $3)
             ON CONFLICT (source, native_id) DO UPDATE SET access = EXCLUDED.access`,
            [source, nativeId, access],
          ),
        );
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
      `SELECT session, digest, state, result, cwd, kind, created FROM ${this.tables.sends} WHERE id = $1`,
      [id],
    );
    return res.rows[0];
  }

  private async lockSendSessionInTx(session: string, tx: SqlExecutor): Promise<void> {
    const lockKey = advisoryLockKey(`ai-pier:send-lock:${this.tables.schema}`, session);
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
  }

  private async settleUnowned(session: string, executor: SqlExecutor = this.runner): Promise<void> {
    const res = await executor.query<{ id: string }>(
      `UPDATE ${this.tables.sends}
          SET state = 'unknown', result = $1
        WHERE session = $2 AND state = 'submitted'
       RETURNING id`,
      [JSON.stringify(UNCONFIRMED_DELIVERY_ERROR), session],
    );
    for (const { id } of res.rows) {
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
    let receipt: Receipt;
    try {
      const claimed = await this.runner.transaction(async (tx) => {
        await this.lockSendSessionInTx(session, tx);
        await this.settleUnowned(session, tx);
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
      try {
        receipt = scope.creation
          ? await this.sessionCredentials.create(id, scope, send)
          : await send();
      } catch (cause) {
        const error = normalizeSendFailure(cause);
        await this.runner.query(
          `UPDATE ${this.tables.sends} SET state = $1, result = $2 WHERE id = $3`,
          [
            error.code === 'delivery_unknown' ? 'unknown' : 'failed',
            JSON.stringify({ code: error.code, message: error.message, status: error.status }),
            id,
          ],
        );
        throw error;
      }
      await this.runner.query(
        `UPDATE ${this.tables.sends} SET state = 'completed', result = $1 WHERE id = $2`,
        [JSON.stringify(receipt), id],
      );
    } finally {
      this.activeSessionLocks.delete(session);
    }

    const targetSessionId = scope.creation ? receipt.sessionId : (receipt.sessionId ?? session);
    if (targetSessionId && scope.settings?.permissionMode) {
      await this.rememberSessionPermissionMode(targetSessionId, scope.settings.permissionMode);
    }
    return receipt;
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
