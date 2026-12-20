import type {
  Agent,
  IssuedSessionGrant,
  LocalQuotaScope,
  Operation,
  PierMcpAccess,
  Receipt,
  ReplySettings,
  Session,
  SessionGrantSummary,
  SessionList,
  SessionMcpProvider,
  SessionShare,
  SessionVisibility,
  ShareMode,
  TurnDelivery,
} from '@ai-pier/core';

import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { WorkspacePermissionSettings } from '../permission-defaults.ts';
import type { BrokerBindingMutation } from '../runtime-broker-protocol.ts';
import type { HubEventBus } from './event-bus.ts';
import type { EventStorage } from './event-types.ts';

export type StorageDriver = 'sqlite' | 'postgres' | (string & {});

export type MaybePromise<T> = T | Promise<T>;

export interface PairedDevice {
  id: string;
  name: string;
  ownerId?: string;
  platform?: string;
  nodeVersion?: string;
  maintenance?: import('@ai-pier/core').DeviceMaintenance;
  lastSeen?: string;
  sessions: Session[];
  issues: SessionList['issues'];
}

export interface JoinedHub {
  id: string;
  origin: string;
  token: string;
  pin?: string;
}

export interface PendingPair extends JoinedHub {
  code: string;
}

export interface RemoteOperationRoute {
  device: string;
  session: string;
  digest: string;
  recordedAt: string;
}

export interface ShareGrant {
  shareId: string;
  sessionId: string;
  mode: ShareMode;
  grantId?: string;
  subject?: string;
}

export interface StoredSessionShare extends SessionShare {
  verifier: string;
}

export interface IssuedShareSession {
  token: string;
  sessionId: string;
  mode: ShareMode;
  expiresAt: string | null;
}

export interface SessionPermissionLock {
  sessionId: string;
  maxPermissionMode: string;
  lockedAt: string;
}

export interface SessionIsolationMetadata {
  sessionId: string;
  visibility: SessionVisibility;
  ephemeral: boolean;
  delegatedOwnerId?: string;
  updatedAt: string;
}

export interface SetSessionIsolationInput {
  visibility?: SessionVisibility;
  ephemeral?: boolean;
  delegatedOwnerId?: string;
}

export interface PendingSessionCreated {
  sessionId: string;
  agent: Agent;
  cwd: string;
  deviceId?: string;
  requestId: string;
  pierMcp?: PierMcpAccess;
  pluginData?: Record<string, unknown>;
  sourceSessionId?: string;
  lineageKind?: 'fork' | 'switch-runtime' | 'create';
}

export interface PendingOperationSecurity {
  permissionMode?: string;
  /** Optimistic-concurrency revision of session_permissions this mode was derived from. */
  permissionRevision?: number;
  maxPermissionMode?: string;
  isolation?: SetSessionIsolationInput;
  sessionCreated?: Omit<PendingSessionCreated, 'sessionId'>;
  humanSend?: { delivery: 'start' | 'steer' | 'queue' };
}

export interface RememberPermissionOptions {
  /**
   * Only overwrite the preference when its revision still matches the one the
   * operation derived its mode from. A newer explicit preference wins.
   */
  expectedRevision?: number;
}

export interface SessionPermissionPreference {
  mode?: string;
  revision: number;
}

export type OperationOutcome =
  | { state: 'completed'; receipt: Receipt }
  | { state: 'failed' | 'unknown'; error: NonNullable<Operation['error']> };

export interface ReconciledOperationEvent {
  requestId: string;
  sessionId: string;
  kind: Operation['kind'];
  outcome: OperationOutcome;
  humanSend?: { delivery: 'start' | 'steer' | 'queue' };
}

export interface RuntimeBindings {
  mcpAccess: [string, PierMcpAccess][];
  sessionProviders: [string, string][];
  sessionProviderScopes?: [string, LocalQuotaScope][];
}

export interface JournalDispatchScope {
  cwd: string;
  kind: Operation['kind'];
  delivery?: TurnDelivery;
  images?: { mediaType: string; sha256: string }[];
  /** Effective settings handed to the adapter, including daemon policy injection. */
  settings?: ReplySettings;
  /**
   * Client-owned settings as received before daemon policy injection. `null`
   * explicitly means the client sent no settings, so the idempotency digest
   * never absorbs a daemon-derived permission mode that drifts across replays.
   * When omitted, the digest falls back to {@link settings}.
   */
  identitySettings?: ReplySettings | null;
  /** Revision of the durable permission preference the injected mode derived from. */
  permissionRevision?: number;
  creation?: boolean;
  sourceSession?: string;
  pierMcp?: PierMcpAccess;
  restrictedPluginId?: string;
}

export interface SessionProvidersHandle {
  assigned(nativeId: string): string | undefined;
  /** Await before returning a successful launch receipt; durable backends may be asynchronous. */
  remember(nativeId: string, providerId: string, scope?: LocalQuotaScope): void | Promise<void>;
  scope?(nativeId: string): LocalQuotaScope | undefined;
}

/**
 * Narrow async storage contract for Hub device identity, pairing invitations,
 * enrolled devices, snapshots, and remote operation routing.
 */
export interface DevicesStorage {
  readonly id: string;
  readonly name: string;
  issueInvitation(ownerId?: string): Promise<string>;
  redeem(code: string, id: string, name: string, token: string): Promise<{ hubId: string }>;
  enroll(
    id: string,
    name: string,
    token: string,
    ownerId?: string,
  ): Promise<{ hubId: string; ownerId?: string }>;
  authorized(id: string, token: string): Promise<boolean>;
  snapshot(id: string, sessions: Session[], issues: SessionList['issues']): Promise<void>;
  setMaintenance(id: string, value?: PairedDevice['maintenance']): Promise<void>;
  updateMetadata(id: string, meta: { platform?: string; nodeVersion?: string }): Promise<void>;
  pruneOffline(
    maxAgeMs: number,
    isOnline: (id: string) => boolean,
  ): Promise<Array<{ id: string; sessions: Session[] }>>;
  list(ownerId?: string): Promise<PairedDevice[]>;
  get(id: string): Promise<PairedDevice | undefined>;
  rename(id: string, label: string): Promise<string>;
  revoke(id: string): Promise<boolean>;
  operationRoute(id: string): Promise<RemoteOperationRoute | undefined>;
  registerOperation(
    id: string,
    device: string,
    session: string,
    kind: string,
    payload: unknown,
  ): Promise<void>;
  joined(): Promise<JoinedHub | undefined>;
  beginPair(origin: string, id: string, code: string, pin?: string): Promise<PendingPair>;
  clearRejectedPair(pending: PendingPair): Promise<void>;
  join(hub: JoinedHub): Promise<void>;
  eventCursor(hubId: string, epoch: string, initial: number): Promise<number>;
  saveEventCursor(hubId: string, epoch: string, cursor: number): Promise<void>;
  leave(): Promise<void>;
  onJoinChange?(listener: (joined: JoinedHub | undefined) => void): () => void;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Narrow async storage contract for Hub send idempotency journal, master access token,
 * password/share auth, SessionGrant capability tokens, permission locks, and session isolation.
 */
export interface JournalStorage {
  /** Required for PostgreSQL. Local journals use the state directory's JSON settings. */
  readonly workspacePermissionSettings?: WorkspacePermissionSettings;
  readonly sessionCredentials: Pick<
    import('../journal.ts').SessionMcpCredentials,
    'resolve' | 'readCreatedSessionId' | 'isRestrictedSession' | 'restrictedNativeIds'
  >;
  readonly token: string;
  readonly directory: string;
  generatedPassword(): Promise<string | undefined>;
  sessionMcp(source: string, servers: SessionMcpProvider['servers']): SessionMcpProvider;
  runtimeBindings(): Promise<RuntimeBindings>;
  applyRuntimeBinding(mutation: BrokerBindingMutation): Promise<void>;
  setActiveOperationProbe?(probe: (requestId: string) => boolean): void;
  savePendingOperationSecurity(requestId: string, meta: PendingOperationSecurity): Promise<void>;
  /**
   * Apply durable security meta to a settled remote operation's real session and consume it.
   * Remote operations have no local `sends` row, so `reconcileOperation` cannot bind their meta.
   */
  applyPendingOperationSecurity(requestId: string, sessionId: string): Promise<boolean>;
  reconcileOperation(
    requestId: string,
    outcome: OperationOutcome,
    options?: { notifyPendingCreated?: boolean },
  ): Promise<boolean>;
  listPendingSessionCreated?(): Promise<PendingSessionCreated[]>;
  clearPendingSessionCreated?(requestId: string): Promise<void>;
  onPendingSessionCreated?(listener: () => void): () => void;
  onOperationReconciled?(listener: (event: ReconciledOperationEvent) => void): () => void;
  sessionProviders(source: string): SessionProvidersHandle;
  rememberSessionPermissionMode(
    sessionId: string,
    mode: string,
    options?: RememberPermissionOptions,
  ): Promise<boolean>;
  sessionPermissionMode(sessionId: string): Promise<string | undefined>;
  sessionPermissionPreference(sessionId: string): Promise<SessionPermissionPreference>;
  lockSessionPermissionMode(
    sessionId: string,
    maxPermissionMode: string,
  ): Promise<SessionPermissionLock>;
  sessionPermissionLock(sessionId: string): Promise<SessionPermissionLock | undefined>;
  allSessionPermissionLocks(): Promise<Map<string, SessionPermissionLock>>;
  setSessionIsolation(
    sessionId: string,
    input: SetSessionIsolationInput,
  ): Promise<SessionIsolationMetadata>;
  sessionIsolation(sessionId: string): Promise<SessionIsolationMetadata | undefined>;
  allSessionIsolations(): Promise<Map<string, SessionIsolationMetadata>>;
  setSessionTitle(sessionId: string, title: string | null): Promise<string | null>;
  sessionTitle(sessionId: string): Promise<string | undefined>;
  allSessionTitles(): Promise<Map<string, string>>;
  setSessionArchived(sessionId: string, archived: boolean, scope?: string): Promise<boolean>;
  isSessionArchived(sessionId: string, scope?: string): Promise<boolean>;
  archivedSessionIds(scope?: string): Promise<Set<string>>;
  issueAccessLink(): Promise<string>;
  redeemAccessLink(invite: string): Promise<string>;
  issueBrowserGrant(): Promise<string>;
  hasBrowserGrant(grant: string): Promise<boolean>;
  passwordVerifier(): Promise<string | undefined>;
  takePasswordAttempt(): Promise<void>;
  issuePasswordSession(verifier: string): Promise<string | undefined>;
  hasPasswordSession(token: string): Promise<boolean>;
  createSessionShare(
    sessionId: string,
    mode: ShareMode,
    verifier: string,
    expiresAtMs: number | null,
  ): Promise<SessionShare>;
  listSessionShares(sessionId: string): Promise<SessionShare[]>;
  getSessionShare(shareId: string): Promise<StoredSessionShare | undefined>;
  updateSessionSharePassword(
    sessionId: string,
    shareId: string,
    verifier: string,
  ): Promise<boolean>;
  revokeSessionShare(sessionId: string, shareId: string): Promise<boolean>;
  issueShareSession(
    shareId: string,
    expectedVerifier: string,
  ): Promise<IssuedShareSession | undefined>;
  resolveShareSession(token: string): Promise<ShareGrant | undefined>;
  issueSessionGrant(
    sessionId: string,
    mode?: ShareMode,
    options?: { ttlSeconds?: number; subject?: string },
  ): Promise<IssuedSessionGrant>;
  resolveSessionGrant(token: string): Promise<ShareGrant | undefined>;
  listSessionGrants(sessionId: string): Promise<SessionGrantSummary[]>;
  revokeSessionGrant(sessionId: string, grantId: string): Promise<boolean>;
  dispatch(
    session: string,
    text: string,
    id: string,
    send: () => Promise<Receipt>,
    scope: JournalDispatchScope,
  ): Promise<Receipt>;
  hasOperation(requestId: string): Promise<boolean>;
  operation(
    requestId: string,
    authorize?: (session: string, cwd: string) => MaybePromise<void>,
  ): Promise<Operation>;
  attentionDismissals(scope?: string): Promise<Record<string, string>>;
  dismissAttention(
    items: readonly { sessionId: string; updatedAt: string }[],
    scope?: string,
  ): Promise<Record<string, string>>;
  restoreAttention(sessionIds?: readonly string[], scope?: string): Promise<Record<string, string>>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Pluggable Hub persistence container (`devices`, `journal`, `events`, cross-replica `eventBus`,
 * and optional controlled `pluginDatabase` context for PostgreSQL-backed plugins).
 */
export interface PierHubStorage {
  readonly driver: StorageDriver;
  readonly devices: DevicesStorage;
  readonly journal: JournalStorage;
  readonly events: EventStorage;
  readonly eventBus: HubEventBus;
  /** Controlled PostgreSQL context forwarded to plugins (undefined for default local SQLite). */
  readonly pluginDatabase?: PluginPostgresDatabaseContext;
  /** Initialize connections, run schema migrations, and load durable Hub identity/tokens. */
  init(): Promise<void>;
  /** Verify backing storage connectivity (used by `GET /readyz`). */
  ping(): Promise<boolean>;
  /** Gracefully close owned connections/handles without terminating externally managed pools. */
  close(): Promise<void>;
}

/** Minimal SQL query result shape compatible with `pg` (`QueryResult`) and embedded PG drivers. */
export interface SqlQueryResult<TRow extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly rowCount?: number | null;
}

/** Parameterized SQL executor (`$1, $2, ...`) compatible with `pg.Pool`, `pg.PoolClient`, and custom queryables. */
export interface SqlExecutor {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlQueryResult<TRow>>;
}

/** Checked-out pooled client compatible with `pg.PoolClient`. */
export interface PgPoolClientLike extends SqlExecutor {
  release(err?: Error | boolean): void;
}

/** Connection pool interface structurally compatible with `pg.Pool`. */
export interface PgPoolLike extends SqlExecutor {
  connect(): Promise<PgPoolClientLike>;
  end(): Promise<void>;
}

export type PgSslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full' | 'no-verify';

export interface PgTlsOptions {
  rejectUnauthorized?: boolean;
  ca?: string | Buffer | readonly (string | Buffer)[];
  cert?: string | Buffer;
  key?: string | Buffer;
  servername?: string;
}

export type PgSslOption = boolean | PgSslMode | PgTlsOptions;

export interface SqliteStorageOptions {
  /** Local state directory for `devices.sqlite`, `journal.sqlite`, and session lock files. */
  stateDir: string;
  /** Optional Hub display name (defaults to machine hostname). */
  name?: string;
}

/**
 * Vendor-neutral PostgreSQL connection & pool options for `createPostgresHubStorage`.
 * Supports standard `connectionString`, TLS/SSL, custom `schema`, dynamic short-lived token
 * callbacks (`password: () => Promise<string>`), and externally managed `pool` / `executor`.
 */
export interface PostgresStorageOptions {
  /** Local state directory for local-only files (`providers.sqlite`, local locks). */
  stateDir: string;
  /** Optional Hub display name (defaults to machine hostname). */
  name?: string;
  /** Standard PostgreSQL connection URI (`postgres://...` or `postgresql://...`). */
  connectionString?: string;
  /** Discrete connection fields (override corresponding parts of `connectionString`). */
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  /** Static password or async callback for cloud IAM short-lived tokens (`pg.PoolConfig.password`). */
  password?: string | (() => string | Promise<string>);
  /** TLS/SSL mode or Node TLS options (overrides `sslmode` in `connectionString` when set). */
  ssl?: PgSslOption;
  /** Target PostgreSQL schema name (default `'public'`; validated SQL identifier). */
  schema?: string;
  /** Externally managed `pg.Pool` (or compatible pool) provided by the host application. */
  pool?: PgPoolLike;
  /** Externally managed single `SqlExecutor` (e.g., custom queryable or embedded Postgres). */
  executor?: SqlExecutor;
  /** Whether `storage.close()` should call `pool.end()` for an externally provided `pool` (default `false`). */
  closePoolOnClose?: boolean;
  /** Pool size / timeout tuning when Hub creates its own internal `pg.Pool`. */
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  applicationName?: string;
  /** Optional custom `HubEventBus` override (defaults to PostgreSQL `LISTEN`/`NOTIFY`). */
  eventBus?: HubEventBus;
  /** Optional validated PostgreSQL `LISTEN`/`NOTIFY` channel name. */
  eventBusChannel?: string;
  /** Optional unique Hub replica/instance ID used for cross-replica echo suppression. */
  instanceId?: string;
  /**
   * Journal send-claim lease duration in milliseconds for multi-replica deployments.
   * Defaults to 30s; the owner renews roughly every third of the duration while a send runs.
   */
  journalLeaseDurationMs?: number;
}

/** Database options passed via `createPierHub({ database })` without duplicating `stateDir` / `name`. */
export type HubDatabaseOptions = Omit<PostgresStorageOptions, 'stateDir' | 'name'>;

/** Any synchronous or asynchronous device store accepted at daemon constructor boundaries. */
export type DevicesStoreInput =
  | DevicesStorage
  | {
      readonly id: string;
      readonly name: string;
      issueInvitation(ownerId?: string): MaybePromise<string>;
      redeem(
        code: string,
        id: string,
        name: string,
        token: string,
      ): MaybePromise<{ hubId: string }>;
      enroll(
        id: string,
        name: string,
        token: string,
        ownerId?: string,
      ): MaybePromise<{ hubId: string; ownerId?: string }>;
      authorized(id: string, token: string): MaybePromise<boolean>;
      snapshot(id: string, sessions: Session[], issues: SessionList['issues']): MaybePromise<void>;
      setMaintenance(id: string, value?: PairedDevice['maintenance']): MaybePromise<void>;
      updateMetadata(
        id: string,
        meta: { platform?: string; nodeVersion?: string },
      ): MaybePromise<void>;
      pruneOffline(
        maxAgeMs: number,
        isOnline: (id: string) => boolean,
      ): MaybePromise<Array<{ id: string; sessions: Session[] }>>;
      list(ownerId?: string): MaybePromise<PairedDevice[]>;
      get(id: string): MaybePromise<PairedDevice | undefined>;
      rename(id: string, label: string): MaybePromise<string>;
      revoke(id: string): MaybePromise<boolean>;
      operationRoute(id: string): MaybePromise<RemoteOperationRoute | undefined>;
      registerOperation(
        id: string,
        device: string,
        session: string,
        kind: string,
        payload: unknown,
      ): MaybePromise<void>;
      joined(): MaybePromise<JoinedHub | undefined>;
      beginPair(origin: string, id: string, code: string, pin?: string): MaybePromise<PendingPair>;
      clearRejectedPair(pending: PendingPair): MaybePromise<void>;
      join(hub: JoinedHub): MaybePromise<void>;
      eventCursor(hubId: string, epoch: string, initial: number): MaybePromise<number>;
      saveEventCursor(hubId: string, epoch: string, cursor: number): MaybePromise<void>;
      leave(): MaybePromise<void>;
      onJoinChange?(listener: (joined: JoinedHub | undefined) => void): () => void;
      ping(): MaybePromise<boolean>;
      close(): MaybePromise<void>;
    };

/** Any synchronous or asynchronous send journal accepted at daemon constructor boundaries. */
export type JournalStoreInput =
  | JournalStorage
  | {
      readonly token: string;
      readonly directory: string;
      generatedPassword(): MaybePromise<string | undefined>;
      sessionMcp(source: string, servers: SessionMcpProvider['servers']): SessionMcpProvider;
      runtimeBindings(): MaybePromise<RuntimeBindings>;
      applyRuntimeBinding(mutation: BrokerBindingMutation): MaybePromise<void>;
      setActiveOperationProbe?(probe: (requestId: string) => boolean): void;
      savePendingOperationSecurity(
        requestId: string,
        meta: PendingOperationSecurity,
      ): MaybePromise<void>;
      applyPendingOperationSecurity(requestId: string, sessionId: string): MaybePromise<boolean>;
      reconcileOperation(requestId: string, outcome: OperationOutcome): MaybePromise<boolean>;
      sessionProviders(source: string): SessionProvidersHandle;
      rememberSessionPermissionMode(
        sessionId: string,
        mode: string,
        options?: RememberPermissionOptions,
      ): MaybePromise<boolean>;
      sessionPermissionMode(sessionId: string): MaybePromise<string | undefined>;
      sessionPermissionPreference(sessionId: string): MaybePromise<SessionPermissionPreference>;
      lockSessionPermissionMode(
        sessionId: string,
        maxPermissionMode: string,
      ): MaybePromise<SessionPermissionLock>;
      sessionPermissionLock(sessionId: string): MaybePromise<SessionPermissionLock | undefined>;
      allSessionPermissionLocks(): MaybePromise<Map<string, SessionPermissionLock>>;
      setSessionIsolation(
        sessionId: string,
        input: SetSessionIsolationInput,
      ): MaybePromise<SessionIsolationMetadata>;
      sessionIsolation(sessionId: string): MaybePromise<SessionIsolationMetadata | undefined>;
      allSessionIsolations(): MaybePromise<Map<string, SessionIsolationMetadata>>;
      setSessionTitle(sessionId: string, title: string | null): MaybePromise<string | null>;
      sessionTitle(sessionId: string): MaybePromise<string | undefined>;
      allSessionTitles(): MaybePromise<Map<string, string>>;
      setSessionArchived(
        sessionId: string,
        archived: boolean,
        scope?: string,
      ): MaybePromise<boolean>;
      isSessionArchived(sessionId: string, scope?: string): MaybePromise<boolean>;
      archivedSessionIds(scope?: string): MaybePromise<Set<string>>;
      issueAccessLink(): MaybePromise<string>;
      redeemAccessLink(invite: string): MaybePromise<string>;
      issueBrowserGrant(): MaybePromise<string>;
      hasBrowserGrant(grant: string): MaybePromise<boolean>;
      passwordVerifier(): MaybePromise<string | undefined>;
      takePasswordAttempt(): MaybePromise<void>;
      issuePasswordSession(verifier: string): MaybePromise<string | undefined>;
      hasPasswordSession(token: string): MaybePromise<boolean>;
      createSessionShare(
        sessionId: string,
        mode: ShareMode,
        verifier: string,
        expiresAtMs: number | null,
      ): MaybePromise<SessionShare>;
      listSessionShares(sessionId: string): MaybePromise<SessionShare[]>;
      getSessionShare(shareId: string): MaybePromise<StoredSessionShare | undefined>;
      updateSessionSharePassword(
        sessionId: string,
        shareId: string,
        verifier: string,
      ): MaybePromise<boolean>;
      revokeSessionShare(sessionId: string, shareId: string): MaybePromise<boolean>;
      issueShareSession(
        shareId: string,
        expectedVerifier: string,
      ): MaybePromise<IssuedShareSession | undefined>;
      resolveShareSession(token: string): MaybePromise<ShareGrant | undefined>;
      issueSessionGrant(
        sessionId: string,
        mode?: ShareMode,
        options?: { ttlSeconds?: number; subject?: string },
      ): MaybePromise<IssuedSessionGrant>;
      resolveSessionGrant(token: string): MaybePromise<ShareGrant | undefined>;
      listSessionGrants(sessionId: string): MaybePromise<SessionGrantSummary[]>;
      revokeSessionGrant(sessionId: string, grantId: string): MaybePromise<boolean>;
      dispatch(
        session: string,
        text: string,
        id: string,
        send: () => Promise<Receipt>,
        scope: JournalDispatchScope,
      ): Promise<Receipt>;
      hasOperation(requestId: string): MaybePromise<boolean>;
      operation(
        requestId: string,
        authorize?: (session: string, cwd: string) => MaybePromise<void>,
      ): MaybePromise<Operation>;
      attentionDismissals(scope?: string): MaybePromise<Record<string, string>>;
      dismissAttention(
        items: readonly { sessionId: string; updatedAt: string }[],
        scope?: string,
      ): MaybePromise<Record<string, string>>;
      restoreAttention(
        sessionIds?: readonly string[],
        scope?: string,
      ): MaybePromise<Record<string, string>>;
      ping(): MaybePromise<boolean>;
      close(): MaybePromise<void>;
    };
