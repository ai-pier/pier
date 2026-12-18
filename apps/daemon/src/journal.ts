import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BrokerDetachedError,
  brokerOperationScope,
  type BrokerBindingMutation,
  type BrokerDispatchContext,
} from './runtime-broker-protocol.ts';
import { currentSessionMcpScope } from '@ai-pier/core/service';
import type { TrustedCallerSession } from '@ai-pier/core/plugin';
import type {
  IssuedSessionGrant,
  Operation,
  PierMcpAccess,
  Receipt,
  SessionGrantSummary,
  SessionMcpProvider,
  SessionMcpScope,
  SessionShare,
  ShareMode,
} from '@ai-pier/core';
import {
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  PierError,
  shareIdPattern,
} from '@ai-pier/core';
import { accessTokenKey, pierDatabase, requirePrivateStateDirectory } from '@ai-pier/core/local';
import {
  ACCESS_LINK_LIFETIME_MS,
  ACCESS_LINK_PATTERN,
  assertRecallMatches,
  attentionDismissalsKey,
  BROWSER_GRANT_LIFETIME_MS,
  computeDispatchDigest,
  computeShareTokenExpiry,
  createPasswordVerifier,
  deriveGeneratedPassword,
  evaluatePermissionLockTransition,
  formatJournalOperation,
  GENERATED_PASSWORD_KEY,
  generateOpaqueToken,
  hashSecret,
  journalOperationChannel,
  mapSessionGrantSummaryRow,
  mapSessionIsolationRow,
  mapSessionShareRow,
  mapShareGrantFromSessionGrantRow,
  MAX_PASSWORD_ATTEMPTS,
  mergeAttentionDismissals,
  normalizeSendFailure,
  normalizeSessionIsolationInput,
  normalizeSessionTitleInput,
  parseAttentionDismissals,
  PASSWORD_ATTEMPT_WINDOW_MS,
  prepareSessionGrant,
  removeAttentionDismissals,
  resolveRecalledEntry,
  SHARE_TOKEN_LIFETIME_MS,
  TOKEN_43_REGEX,
  UNCONFIRMED_DELIVERY_ERROR,
  validatePermissionLockInput,
  type JournalSendEntry,
} from './storage/journal-logic.ts';
import type {
  IssuedShareSession,
  JournalDispatchScope,
  JournalStoreInput,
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
  ShareGrant,
  StoredSessionShare,
} from './storage/types.ts';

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

export type SessionCredentialRecord = TrustedCallerSession & {
  source?: string;
  nativeId?: string;
  access?: PierMcpAccess;
};

// Keep the native launch path synchronous on either journal backend. Persist only the
// binding, and derive the opaque environment value again when a session is resumed.
export class SessionMcpCredentials {
  private readonly requests = new Map<string, SessionCredentialRecord>();
  private readonly sessions = new Map<string, SessionCredentialRecord>();
  private readonly native = new Map<string, SessionCredentialRecord>();
  private readonly digests = new Map<string, SessionCredentialRecord>();
  private readonly key: string;
  private readonly write: (key: string, value: string) => MaybePromise<void>;

  constructor(
    key: string,
    entries: readonly { value: string }[],
    write: (key: string, value: string) => MaybePromise<void>,
  ) {
    this.key = key;
    this.write = write;
    for (const row of entries) this.index(JSON.parse(row.value));
  }

  private credential(requestId: string) {
    return createHmac('sha256', this.key)
      .update('pier/session-mcp/v1/' + requestId)
      .digest('base64url');
  }

  index(entry: SessionCredentialRecord) {
    const { requestId, sessionId, source, nativeId } = entry;
    this.requests.set(requestId, entry);
    this.digests.set(hashSecret(this.credential(requestId)), entry);
    if (sessionId) this.sessions.set(sessionId, entry);
    if (source && nativeId) this.native.set(source + '\0' + nativeId, entry);
  }

  resolve(credential: string): TrustedCallerSession | undefined {
    if (!TOKEN_43_REGEX.test(credential)) return;
    const entry = this.digests.get(hashSecret(credential));
    if (!entry) return;
    const { requestId, sessionId, restrictedPluginId, access } = entry;
    return { requestId, sessionId, restrictedPluginId, access: access ?? 'read-write' };
  }

  readCreatedSessionId(pluginId: string, requestId: string) {
    const entry = this.requests.get(requestId);
    return entry?.restrictedPluginId === pluginId ? entry.sessionId : undefined;
  }

  isRestrictedSession(sessionId: string) {
    return this.sessions.has(sessionId);
  }

  // Called only after claiming the operation. Forks inherit the restriction, never
  // the original credential. A native ID may arrive before the first turn settles.
  async create(requestId: string, scope: JournalDispatchScope, send: () => Promise<Receipt>) {
    const parent = scope.sourceSession ? this.sessions.get(scope.sourceSession) : undefined;
    const restrictedPluginId = scope.restrictedPluginId ?? parent?.restrictedPluginId;
    if (!restrictedPluginId) return send();
    const access: PierMcpAccess =
      scope.pierMcp === 'read' ||
      parent?.access === 'read' ||
      isReadOnlyPermissionMode(scope.settings?.permissionMode)
        ? 'read'
        : 'read-write';
    const key = 'mcp-session:' + requestId;
    const entry: SessionCredentialRecord = { requestId, restrictedPluginId, access };
    await this.write(key, JSON.stringify(entry));
    this.index(entry);
    const receipt = await send();
    if (receipt.sessionId && this.sessions.has(receipt.sessionId))
      throw new PierError('source_identity_mismatch', 'MCP 会话身份冲突。', 403);
    return receipt;
  }

  settlement(requestId: string, sessionId?: string) {
    const entry = this.requests.get(requestId);
    if (!entry) return;
    if (sessionId && this.sessions.has(sessionId) && this.sessions.get(sessionId) !== entry)
      throw new PierError('source_identity_mismatch', 'MCP 会话身份冲突。', 403);
    return { ...entry, sessionId };
  }

  restrictedNativeIds(source: string): string[] {
    const prefix = source + '\0';
    const ids: string[] = [];
    for (const key of this.native.keys()) {
      if (key.startsWith(prefix)) ids.push(key.slice(prefix.length));
    }
    return ids;
  }

  runtimeBindings(
    mcp: Map<string, PierMcpAccess>,
    providers: Map<string, string>,
  ): RuntimeBindings {
    const access = new Map(mcp);
    for (const [key, entry] of this.native) access.set(key, entry.access!);
    return { mcpAccess: [...access], sessionProviders: [...providers] };
  }

  private remember(
    source: string,
    nativeId: string,
    access: PierMcpAccess,
    scope?: SessionMcpScope,
  ) {
    const entry = scope?.requestId ? this.requests.get(scope.requestId) : undefined;
    const existing = this.native.get(source + '\0' + nativeId);
    if ((existing && existing !== entry) || (entry?.source && existing !== entry))
      throw new PierError('source_identity_mismatch', 'MCP 会话来源不一致。', 403);
    if (!entry) return;
    // Never retain a generic workspace grant or widen a restricted session's read-only ceiling.
    const effectiveAccess = entry.access === 'read' || access === 'read' ? 'read' : 'read-write';
    Object.assign(entry, { source, nativeId, access: effectiveAccess });
    this.index(entry);
    return entry;
  }

  async rememberBroker(mutation: Extract<BrokerBindingMutation, { type: 'mcp.remember' }>) {
    const { source, nativeId, access, scope } = mutation;
    const entry = this.remember(source, nativeId, access, scope);
    if (!entry) return false;
    await this.write('mcp-session:' + entry.requestId, JSON.stringify(entry));
    return true;
  }

  wrap(source: string, provider: SessionMcpProvider): SessionMcpProvider {
    const native = (id: string) => this.native.get(source + '\0' + id);
    return {
      access: (id) => native(id)?.access ?? provider.access(id),
      servers: (access, provided) => {
        const scope = currentSessionMcpScope() ?? provided;
        const sessionId = scope?.sessionId;
        const entry = scope?.requestId
          ? this.requests.get(scope.requestId)
          : ((scope?.nativeId ? native(scope.nativeId) : undefined) ??
            (sessionId ? this.sessions.get(sessionId) : undefined));
        if (!entry) return provider.servers(access, scope);
        if (
          (entry.source && entry.source !== source) ||
          (sessionId && entry.sessionId && entry.sessionId !== sessionId)
        )
          throw new PierError('source_identity_mismatch', 'MCP 会话来源不一致。', 403);
        const credential = this.credential(entry.requestId);
        const effectiveAccess: PierMcpAccess =
          entry.access === 'read' || access === 'read' ? 'read' : 'read-write';
        const servers = provider.servers(effectiveAccess, {
          ...scope,
          restrictedPluginId: entry.restrictedPluginId,
        });
        const server = servers.pier_sessions;
        if (!server) throw new PierError('pier_mcp_unavailable', '无法启动受限工具。', 409);
        // A runtime that drops env must never start a workspace-authorized subprocess.
        return {
          pier_sessions: {
            ...server,
            args: [...server.args, '--restricted'],
            env: { ...server.env, PIER_MCP_SESSION_CREDENTIAL: credential },
          },
        };
      },
      remember: (nativeId, access, provided) => {
        const scope = currentSessionMcpScope() ?? provided;
        if (!this.remember(source, nativeId, access, scope))
          provider.remember(nativeId, access, scope);
      },
    };
  }
}

/** Run only after a durable claim. Detaching releases this process, not the native operation. */
export async function deliverClaimedOperation(
  journal: Pick<JournalStoreInput, 'savePendingOperationSecurity' | 'reconcileOperation'> & {
    sessionCredentials: SessionMcpCredentials;
  },
  id: string,
  send: () => Promise<Receipt>,
  scope: JournalDispatchScope,
) {
  const context: BrokerDispatchContext = { requestId: id, cwd: scope.cwd };
  const deliver = () => brokerOperationScope.run(context, send);
  let receipt: Receipt;
  try {
    if (!scope.creation && scope.settings?.permissionMode)
      await journal.savePendingOperationSecurity(id, {
        permissionMode: scope.settings.permissionMode,
      });
    receipt = scope.creation
      ? await journal.sessionCredentials.create(id, scope, deliver)
      : await deliver();
  } catch (cause) {
    if (cause instanceof BrokerDetachedError) throw cause;
    const error = normalizeSendFailure(cause);
    await journal.reconcileOperation(id, {
      state: error.code === 'delivery_unknown' ? 'unknown' : 'failed',
      error: { code: error.code, message: error.message, status: error.status },
    });
    context.onSettled?.();
    throw error;
  }
  await journal.reconcileOperation(id, { state: 'completed', receipt });
  context.onSettled?.();
  return receipt;
}

export class SendJournal {
  readonly sessionCredentials: SessionMcpCredentials;
  private readonly db: DatabaseSync;
  private readonly locks: string;
  private isActive?: (requestId: string) => boolean;
  private readonly pendingCreatedListeners = new Set<() => void>();
  private readonly operationReconciledListeners = new Set<
    (event: ReconciledOperationEvent) => void
  >();
  private closed = false;
  readonly token: string;
  readonly directory: string;

  constructor(dir: string) {
    this.directory = dir;
    this.locks = join(dir, 'locks');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    requirePrivateStateDirectory(dir);
    mkdirSync(this.locks, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, pierDatabase));
    this.db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS access_links (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_grants (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS password_auth (id INTEGER PRIMARY KEY CHECK(id=1), verifier TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS password_sessions (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS password_attempts (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_shares (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('read-only','reply')),
        verifier TEXT NOT NULL,
        expires INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS session_shares_session ON session_shares(session_id);
      CREATE TABLE IF NOT EXISTS share_sessions (
        digest TEXT PRIMARY KEY,
        share_id TEXT NOT NULL REFERENCES session_shares(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('read-only','reply')),
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS share_sessions_share ON share_sessions(share_id);
      CREATE TABLE IF NOT EXISTS session_grants (
        id TEXT PRIMARY KEY,
        digest TEXT UNIQUE NOT NULL,
        session_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('read-only','reply')),
        subject TEXT,
        expires INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS session_grants_session ON session_grants(session_id);
      CREATE TABLE IF NOT EXISTS sends (id TEXT PRIMARY KEY, session TEXT NOT NULL, cwd TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL,
        state TEXT NOT NULL, result TEXT, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS session_mcp (
        source TEXT NOT NULL, native_id TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','read-write')),
        PRIMARY KEY(source,native_id)
      );
      CREATE TABLE IF NOT EXISTS session_providers (
        source TEXT NOT NULL, native_id TEXT NOT NULL, provider_id TEXT NOT NULL,
        PRIMARY KEY(source,native_id)
      );
      CREATE TABLE IF NOT EXISTS session_permissions (
        session_id TEXT PRIMARY KEY,
        permission_mode TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_permission_locks (
        session_id TEXT PRIMARY KEY,
        max_permission_mode TEXT NOT NULL,
        locked_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_isolation (
        session_id TEXT PRIMARY KEY,
        visibility TEXT NOT NULL DEFAULT 'normal' CHECK(visibility IN ('normal','hidden')),
        ephemeral INTEGER NOT NULL DEFAULT 0 CHECK(ephemeral IN (0, 1)),
        delegated_owner_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_titles (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sends_submitted ON sends(session) WHERE state='submitted';`);
    this.db
      .prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)')
      .run(accessTokenKey, generateOpaqueToken());
    this.token = this.db.prepare('SELECT value FROM settings WHERE key=?').get(accessTokenKey)!
      .value as string;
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

  private initializePassword() {
    if (this.passwordVerifier()) return;
    const verifier = createPasswordVerifier(deriveGeneratedPassword(this.token));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.passwordVerifier()) {
        this.db.prepare('INSERT INTO password_auth VALUES (1,?)').run(verifier);
        this.db
          .prepare('INSERT INTO settings(key,value) VALUES (?,?)')
          .run(GENERATED_PASSWORD_KEY, verifier);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  generatedPassword(): string | undefined {
    const row = this.db
      .prepare(
        'SELECT 1 FROM settings s JOIN password_auth p ON s.value=p.verifier WHERE s.key=? AND p.id=1',
      )
      .get(GENERATED_PASSWORD_KEY);
    return row ? deriveGeneratedPassword(this.token) : undefined;
  }

  runtimeBindings(): RuntimeBindings {
    const mcp = this.db.prepare('SELECT source,native_id,access FROM session_mcp').all();
    const providers = this.db
      .prepare('SELECT source,native_id,provider_id FROM session_providers')
      .all();
    return this.sessionCredentials.runtimeBindings(
      new Map(mcp.map((row) => [row.source + '\0' + row.native_id, row.access as PierMcpAccess])),
      new Map(providers.map((row) => [row.source + '\0' + row.native_id, String(row.provider_id)])),
    );
  }

  async applyRuntimeBinding(mutation: BrokerBindingMutation) {
    const { source, nativeId } = mutation;
    if (mutation.type === 'provider.remember') {
      this.sessionProviders(source).remember(nativeId, mutation.providerId);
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
      'SELECT provider_id FROM session_providers WHERE source=? AND native_id=?',
    );
    const write = this.db.prepare(
      'INSERT OR REPLACE INTO session_providers(source,native_id,provider_id) VALUES(?,?,?)',
    );
    const remove = this.db.prepare('DELETE FROM session_providers WHERE source=? AND native_id=?');
    return {
      assigned(nativeId: string) {
        return read.get(source, nativeId)?.provider_id as string | undefined;
      },
      remember(nativeId: string, providerId: string) {
        if (!providerId || providerId === 'native') remove.run(source, nativeId);
        else write.run(source, nativeId, providerId);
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

  private transaction<T>(work: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
      if (transition.action === 'tighten') this.rememberSessionPermissionMode(id, mode);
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

  issueAccessLink() {
    const invite = generateOpaqueToken();
    const now = Date.now();
    this.db.prepare('DELETE FROM access_links WHERE expires<=?').run(now);
    this.db
      .prepare('INSERT INTO access_links VALUES(?,?)')
      .run(hashSecret(invite), now + ACCESS_LINK_LIFETIME_MS);
    return invite;
  }

  redeemAccessLink(invite: string) {
    const result = this.db
      .prepare('DELETE FROM access_links WHERE digest=? AND expires>?')
      .run(hashSecret(invite), Date.now());
    if (!result.changes)
      throw new PierError(
        'access_link_expired',
        '授权链接已使用或已过期，请打开新的授权链接。',
        410,
      );
    return this.token;
  }

  issueBrowserGrant() {
    const grant = generateOpaqueToken();
    const now = Date.now();
    this.db.prepare('DELETE FROM browser_grants WHERE expires<=?').run(now);
    this.db
      .prepare('INSERT INTO browser_grants VALUES (?,?)')
      .run(hashSecret(grant), now + BROWSER_GRANT_LIFETIME_MS);
    return grant;
  }

  hasBrowserGrant(grant: string) {
    return !!this.db
      .prepare('SELECT 1 FROM browser_grants WHERE digest=? AND expires>?')
      .get(hashSecret(grant), Date.now());
  }

  passwordVerifier(): string | undefined {
    return this.db.prepare('SELECT verifier FROM password_auth WHERE id=1').get()?.verifier as
      | string
      | undefined;
  }

  takePasswordAttempt() {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('DELETE FROM password_attempts WHERE at<=?')
        .run(now - PASSWORD_ATTEMPT_WINDOW_MS);
      const count = Number(
        this.db.prepare('SELECT count(*) AS count FROM password_attempts').get()!.count,
      );
      if (count >= MAX_PASSWORD_ATTEMPTS)
        throw new PierError('login_rate_limited', '尝试次数过多，请稍后再试。', 429);
      this.db.prepare('INSERT INTO password_attempts VALUES (?)').run(now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  issuePasswordSession(verifier: string): string | undefined {
    const token = generateOpaqueToken();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.passwordVerifier() !== verifier) {
        this.db.exec('ROLLBACK');
        return;
      }
      const now = Date.now();
      this.db.prepare('DELETE FROM password_sessions WHERE expires<=?').run(now);
      this.db
        .prepare('INSERT INTO password_sessions VALUES (?,?)')
        .run(hashSecret(token), now + BROWSER_GRANT_LIFETIME_MS);
      this.db.exec('COMMIT');
      return token;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hasPasswordSession(token: string) {
    return (
      TOKEN_43_REGEX.test(token) &&
      !!this.db
        .prepare('SELECT 1 FROM password_sessions WHERE digest=? AND expires>?')
        .get(hashSecret(token), Date.now())
    );
  }

  createSessionShare(
    sessionId: string,
    mode: ShareMode,
    verifier: string,
    expiresAtMs: number | null,
  ): SessionShare {
    const id = randomBytes(16).toString('base64url');
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO session_shares(id, session_id, mode, verifier, expires, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run(id, sessionId, mode, verifier, expiresAtMs, createdAt);
    return {
      id,
      sessionId,
      mode,
      expiresAt: expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(),
      createdAt,
    };
  }

  listSessionShares(sessionId: string): SessionShare[] {
    const now = Date.now();
    this.db.prepare('DELETE FROM session_shares WHERE expires IS NOT NULL AND expires<=?').run(now);
    const rows = this.db
      .prepare(
        'SELECT id, session_id, mode, expires, created_at FROM session_shares WHERE session_id=? ORDER BY created_at DESC',
      )
      .all(sessionId) as unknown as Array<{
      id: string;
      session_id: string;
      mode: string;
      expires: number | null;
      created_at: string;
    }>;
    return rows.map((row) => mapSessionShareRow(row));
  }

  getSessionShare(shareId: string): StoredSessionShare | undefined {
    if (!shareIdPattern.test(shareId)) return undefined;
    const row = this.db
      .prepare(
        'SELECT id, session_id, mode, verifier, expires, created_at FROM session_shares WHERE id=? AND (expires IS NULL OR expires>?)',
      )
      .get(shareId, Date.now()) as unknown as
      | {
          id: string;
          session_id: string;
          mode: string;
          verifier: string;
          expires: number | null;
          created_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return { ...mapSessionShareRow(row), verifier: row.verifier };
  }

  updateSessionSharePassword(sessionId: string, shareId: string, verifier: string): boolean {
    if (!shareIdPattern.test(shareId)) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated = this.db
        .prepare(
          'UPDATE session_shares SET verifier=? WHERE id=? AND session_id=? AND (expires IS NULL OR expires>?)',
        )
        .run(verifier, shareId, sessionId, Date.now());
      if (!updated.changes) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare('DELETE FROM share_sessions WHERE share_id=?').run(shareId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  revokeSessionShare(sessionId: string, shareId: string): boolean {
    if (!shareIdPattern.test(shareId)) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.db
        .prepare('SELECT 1 FROM session_shares WHERE id=? AND session_id=?')
        .get(shareId, sessionId);
      if (!target) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare('DELETE FROM share_sessions WHERE share_id=?').run(shareId);
      const removed = this.db
        .prepare('DELETE FROM session_shares WHERE id=? AND session_id=?')
        .run(shareId, sessionId);
      this.db.exec('COMMIT');
      return Number(removed.changes) > 0;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  issueShareSession(shareId: string, expectedVerifier: string): IssuedShareSession | undefined {
    if (!shareIdPattern.test(shareId)) return undefined;
    const token = generateOpaqueToken();
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const share = this.db
        .prepare(
          'SELECT id, session_id, mode, verifier, expires FROM session_shares WHERE id=? AND (expires IS NULL OR expires>?)',
        )
        .get(shareId, now) as unknown as
        | {
            id: string;
            session_id: string;
            mode: ShareMode;
            verifier: string;
            expires: number | null;
          }
        | undefined;
      if (!share || share.verifier !== expectedVerifier) {
        this.db.exec('ROLLBACK');
        return undefined;
      }
      this.db.prepare('DELETE FROM share_sessions WHERE expires<=?').run(now);
      const tokenExpires = computeShareTokenExpiry(share.expires, now);
      this.db
        .prepare(
          'INSERT INTO share_sessions(digest, share_id, session_id, mode, expires) VALUES (?,?,?,?,?)',
        )
        .run(hashSecret(token), share.id, share.session_id, share.mode, tokenExpires);
      this.db.exec('COMMIT');
      return {
        token,
        sessionId: share.session_id,
        mode: share.mode,
        expiresAt: share.expires === null ? null : new Date(share.expires).toISOString(),
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  resolveShareSession(token: string): ShareGrant | undefined {
    if (!TOKEN_43_REGEX.test(token)) return undefined;
    const now = Date.now();
    const row = this.db
      .prepare(
        `SELECT ss.share_id, ss.session_id, ss.mode
         FROM share_sessions ss
         JOIN session_shares s ON s.id = ss.share_id
         WHERE ss.digest=? AND ss.expires>? AND (s.expires IS NULL OR s.expires>?)`,
      )
      .get(hashSecret(token), now, now) as unknown as
      | { share_id: string; session_id: string; mode: ShareMode }
      | undefined;
    if (row) return { shareId: row.share_id, sessionId: row.session_id, mode: row.mode };
    return this.resolveSessionGrant(token);
  }

  /** Issue a passwordless, short-lived single-session capability token for trusted host embedding. */
  issueSessionGrant(
    sessionId: string,
    mode: ShareMode = 'read-only',
    options: { ttlSeconds?: number; subject?: string } = {},
  ): IssuedSessionGrant {
    const now = Date.now();
    const prepared = prepareSessionGrant(sessionId, mode, options, now);
    this.db.prepare('DELETE FROM session_grants WHERE expires<=?').run(now);
    this.db
      .prepare(
        'INSERT INTO session_grants(id, digest, session_id, mode, subject, expires, created_at) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        prepared.grant.grantId,
        prepared.digest,
        sessionId,
        mode,
        prepared.subject,
        prepared.expiresMs,
        prepared.grant.createdAt,
      );
    return prepared.grant;
  }

  resolveSessionGrant(token: string): ShareGrant | undefined {
    if (!TOKEN_43_REGEX.test(token)) return undefined;
    const row = this.db
      .prepare(
        'SELECT id, session_id, mode, subject FROM session_grants WHERE digest=? AND expires>?',
      )
      .get(hashSecret(token), Date.now()) as unknown as
      | { id: string; session_id: string; mode: ShareMode; subject: string | null }
      | undefined;
    return row ? mapShareGrantFromSessionGrantRow(row) : undefined;
  }

  listSessionGrants(sessionId: string): SessionGrantSummary[] {
    const now = Date.now();
    this.db.prepare('DELETE FROM session_grants WHERE expires<=?').run(now);
    const rows = this.db
      .prepare(
        'SELECT id, session_id, mode, subject, expires, created_at FROM session_grants WHERE session_id=? ORDER BY created_at DESC',
      )
      .all(sessionId) as unknown as Array<{
      id: string;
      session_id: string;
      mode: ShareMode;
      subject: string | null;
      expires: number;
      created_at: string;
    }>;
    return rows.map((row) => mapSessionGrantSummaryRow(row));
  }

  revokeSessionGrant(sessionId: string, grantId: string): boolean {
    const removed = this.db
      .prepare('DELETE FROM session_grants WHERE id=? AND session_id=?')
      .run(grantId, sessionId);
    return Number(removed.changes) > 0;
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

  setActiveOperationProbe(probe: (requestId: string) => boolean) {
    this.isActive = probe;
  }

  savePendingOperationSecurity(requestId: string, meta: PendingOperationSecurity) {
    this.db
      .prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)')
      .run('op-meta:' + requestId, JSON.stringify(meta));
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
    let reconciled: { sessionId: string; kind: Operation['kind'] } | undefined;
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
      if (outcome.state !== 'unknown') {
        const row = this.db
          .prepare('DELETE FROM settings WHERE key=? RETURNING value')
          .get('op-meta:' + requestId);
        if (outcome.state === 'completed' && row) {
          const meta: PendingOperationSecurity = JSON.parse(String(row.value));
          if (session && meta.maxPermissionMode)
            this.lockPermission(session, meta.maxPermissionMode);
          if (meta.permissionMode)
            this.rememberSessionPermissionMode(
              session ?? String(send.session),
              meta.permissionMode,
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

  /** A released session lock does not end operations still owned by the broker. */
  private settleUnowned(session: string) {
    const rows = this.db
      .prepare("SELECT id FROM sends WHERE session=? AND state='submitted'")
      .all(session) as { id: string }[];
    for (const { id } of rows) {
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
    }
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
      const activeOther = this.db
        .prepare("SELECT 1 FROM sends WHERE session=? AND state='submitted' AND id<>? LIMIT 1")
        .get(session, id);
      if (activeOther) throw new PierError('send_in_progress', '这段会话正在处理另一次操作', 409);
      const claim = this.db
        .prepare(
          "INSERT OR IGNORE INTO sends(id,session,cwd,kind,digest,state) VALUES(?,?,?,?,?,'submitted')",
        )
        .run(id, session, scope.cwd, scope.kind, digest);
      if (!claim.changes) return this.recall(id, session, digest)!;
      return await deliverClaimedOperation(this, id, send, scope);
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
