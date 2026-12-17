import type {
  Agent,
  AttentionItem,
  Detail,
  Operation,
  PermissionMode,
  ProviderProfile,
  Session,
  SessionArtifact,
  RuntimeSource,
  PierEvent,
  PierMcpAccess,
  Receipt,
  ReplySettings,
  SessionList,
} from './index.ts';
import type { CliExtensionContext } from './runtime.ts';
export const pluginProtocolVersion = 1;
export const pluginIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const pluginToolNamePattern = /^[a-z][a-z0-9_]{1,63}$/;
export const pluginSkillNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const pluginMethodNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
export const pluginStreamTypePattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
export type PierPluginCliContext = CliExtensionContext;
export type { CliExtensionContext };

export interface PierPluginSkillBundle {
  /** Standalone skill directory name; strictly matches /^[a-z0-9][a-z0-9-]{0,63}$/ and cannot be "ai-pier". */
  name: string;
  /** Description injected into the standalone SKILL.md YAML header. */
  description: string;
  /** Concise entry guide markdown body. */
  body: string | (() => string | Promise<string>);
  /** On-demand reference docs written under <skillRoot>/<name>/references/<relPath>. */
  references?: Readonly<Record<string, string | (() => string | Promise<string>)>>;
}

const pierPluginCliError = Symbol.for('ai-pier.plugin-cli-error.v1');

export interface PierPluginCliErrorOptions {
  exitCode?: number;
  recoverable?: boolean;
  hint?: string;
  details?: unknown;
  cause?: unknown;
}

export interface PierPluginCliErrorLike {
  code: string;
  message: string;
  exitCode?: number;
  recoverable?: boolean;
  hint?: string;
  details?: unknown;
}

/** Structured CLI error allowing plugins to preserve semantic exit codes and machine-readable diagnostics. */
export class PierPluginCliError extends Error implements PierPluginCliErrorLike {
  readonly [pierPluginCliError] = true;
  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && (value as PierPluginCliError)[pierPluginCliError] === true;
  }
  readonly code: string;
  readonly exitCode?: number;
  readonly recoverable?: boolean;
  readonly hint?: string;
  readonly details?: unknown;

  constructor(code: string, message: string, options?: PierPluginCliErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PierPluginCliError';
    this.code = code;
    if (options?.exitCode !== undefined) this.exitCode = options.exitCode;
    if (options?.recoverable !== undefined) this.recoverable = options.recoverable;
    if (options?.hint !== undefined) this.hint = options.hint;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export function isPierPluginCliError(value: unknown): value is PierPluginCliErrorLike {
  if (value instanceof PierPluginCliError) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === 'string' &&
    candidate.code.length > 0 &&
    typeof candidate.exitCode === 'number'
  );
}
/** Completion metadata only. Access is the tool's declared permission requirement. */
export interface AgentToolCallEvent {
  readonly toolName: string;
  readonly pluginId?: string;
  readonly access: PierMcpAccess;
  readonly sessionId?: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly at: string;
}

export interface PluginAgentToolDescriptor {
  name: string;
  title: string;
  description: string;
  access: PierMcpAccess;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}
export interface PluginAgentToolContext {
  access: PierMcpAccess;
  request(input: {
    method: 'POST' | 'PATCH' | 'GET' | 'PUT' | 'DELETE';
    url: string;
    payload?: object;
  }): Promise<object>;
}
export interface PluginAgentToolDefinition extends PluginAgentToolDescriptor {
  handler(args: Record<string, unknown>, ctx: PluginAgentToolContext): object | Promise<object>;
}
export interface PierPluginWebAsset {
  entryFile: string;
  cssFile?: string;
}
export interface PierDevicePluginDescriptor {
  id: string;
  version: string;
  methods?: readonly string[];
  streams?: readonly string[];
}
export interface PierDeviceCapabilities {
  chunkedRpc?: boolean;
  pluginCall?: boolean;
  deviceStream?: boolean;
  historyWindows?: boolean;
  lazyToolBodies?: boolean;
  creationControls?: boolean;
  artifacts?: boolean;
}
export interface PierPluginDeviceInfo {
  id: string;
  name: string;
  role: 'hub' | 'node';
  local: boolean;
  online: boolean;
  ownerId?: string;
  platform?: string;
  nodeVersion?: string;
  lastSeen?: string;
  plugins: readonly PierDevicePluginDescriptor[];
  capabilities: PierDeviceCapabilities;
}
export interface PluginWorkspaceRole {
  readonly role: 'hub' | 'node';
  readonly hubId?: string;
  readonly hubOrigin?: string;
  readonly connection?: string;
}
export interface PierNodeMethodContext {
  readonly pluginId: string;
  readonly method: string;
  readonly callerPluginId: string;
  readonly deviceId: string;
  readonly signal: AbortSignal;
}
export type PierNodeMethodHandler<TParams = unknown, TResult = unknown> = (
  params: TParams,
  ctx: PierNodeMethodContext,
) => TResult | Promise<TResult>;
export type PierStreamData = Uint8Array | string;
export interface PierStreamControlMessage {
  type: string;
  payload?: Record<string, unknown>;
}
export interface PierDeviceStreamCloseInfo {
  code?: number;
  reason?: string;
  error?: Error;
}
export interface PierDeviceStream {
  readonly streamId: string;
  readonly deviceId: string;
  readonly pluginId: string;
  readonly streamType: string;
  /** Backpressure high-water mark in bytes (default 512 KiB). */
  readonly maxBufferedBytes: number;
  /** Current approximate outbound buffered bytes queued toward the peer. */
  readonly bufferedBytes: number;
  /** True when outbound buffering has reached or exceeded `maxBufferedBytes` or peer paused delivery. */
  readonly backpressured: boolean;
  /** True once the stream has closed. */
  readonly closed: boolean;
  /**
   * Enqueue a binary or text frame. Returns `true` when below the backpressure threshold,
   * or `false` when callers should pause and await `waitForDrain()` / `onDrain()`.
   */
  send(data: PierStreamData): boolean;
  /** Enqueue an out-of-band JSON control/metadata frame without colliding with binary/text data. */
  sendControl(message: PierStreamControlMessage): boolean;
  /** Resolves once outbound buffering drops below the low-water mark (rejects if closed or aborted). */
  waitForDrain(signal?: AbortSignal): Promise<void>;
  /** Subscribe to inbound binary (`Uint8Array`) or text (`string`) data frames. */
  onData(listener: (data: PierStreamData) => void): () => void;
  /** Subscribe to inbound JSON control/metadata frames. */
  onControl(listener: (message: PierStreamControlMessage) => void): () => void;
  /** Subscribe to drain notifications emitted after backpressure clears. */
  onDrain(listener: () => void): () => void;
  /** Subscribe to backpressure state transitions (`true` = paused, `false` = resumed). */
  onBackpressure(listener: (paused: boolean) => void): () => void;
  /** Subscribe to stream close (invoked at most once; immediately if already closed). */
  onClose(listener: (info: PierDeviceStreamCloseInfo) => void): () => void;
  /** Signal flow-control backpressure to pause inbound delivery from the peer. */
  pause(): void;
  /** Resume inbound delivery and signal flow-control credit to the peer. */
  resume(): void;
  /** Close the duplex stream cleanly (idempotent). */
  close(code?: number, reason?: string): void;
}
export interface PierNodeStreamContext {
  readonly pluginId: string;
  readonly streamType: string;
  readonly callerPluginId: string;
  readonly deviceId: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
}
export type PierNodeStreamHandler = (
  stream: PierDeviceStream,
  ctx: PierNodeStreamContext,
) => void | Promise<void>;
export interface PierLocalPathInfo {
  exists: boolean;
  isFile: boolean;
  isDirectory: boolean;
  realPath?: string;
}
export interface PierNodePluginHost {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly stateDir: string;
  readonly config: Readonly<Record<string, unknown>>;
  /** Register an RPC method handler for this plugin on the local Hub or remote Node. */
  registerMethod<TParams = unknown, TResult = unknown>(
    method: string,
    handler: PierNodeMethodHandler<TParams, TResult>,
  ): void;
  /** Register an on-demand duplex data-stream handler for `openDeviceStream`. */
  registerStreamHandler(streamType: string, handler: PierNodeStreamHandler): void;
  /** Resolve and validate a local path (optionally confined inside `rootDir`) without mutating disk. */
  resolveLocalPath(targetPath: string, rootDir?: string): string;
  /** Read-only inspection of a local path's existence, type, and canonical real path. */
  inspectLocalPath(targetPath: string): Promise<PierLocalPathInfo>;
  /** Optional read-only profile root directories of loaded local runtime bindings on this device. */
  listRuntimeRoots?(): PluginRuntimeRoot[];
  log(
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ): void;
}
export type PierNodePluginCleanup =
  | void
  | (() => void | Promise<void>)
  | { close?(): void | Promise<void> };
export interface PierPlugin {
  protocolVersion: typeof pluginProtocolVersion;
  id: string;
  name: string;
  version?: string;
  description?: string;
  /** Plugin IDs that cannot be active alongside this plugin. */
  readonly conflicts?: readonly string[];
  /** Capability names for which only one plugin can be active. */
  readonly exclusiveCapabilities?: readonly string[];
  /** Optional explicit allowlist of other plugin IDs permitted to invoke this plugin's `node()` RPC/streams. */
  allowPluginCallFrom?: readonly string[];
  server?(
    host: PierPluginServerHost,
  ): void | { close?(): void | Promise<void> } | Promise<void | { close?(): void | Promise<void> }>;
  node?(host: PierNodePluginHost): PierNodePluginCleanup | Promise<PierNodePluginCleanup>;
  cli?(context: PierPluginCliContext): void | Promise<void>;
  skill?: string | (() => string | Promise<string>);
  /** Lightweight summary appended to ai-pier/SKILL.md instead of full `skill` when provided. */
  skillSummary?: string;
  /** Standalone progressive skill bundles installed under <skillRoot>/<bundle.name>/. */
  skills?:
    | readonly PierPluginSkillBundle[]
    | (() => readonly PierPluginSkillBundle[] | Promise<readonly PierPluginSkillBundle[]>);
  web?: PierPluginWebAsset;
}
export interface PierPluginSummary extends Pick<
  PierPlugin,
  'id' | 'name' | 'version' | 'description'
> {
  capabilities: {
    routes: boolean;
    mcpTools: number;
    cli: boolean;
    web: boolean;
    skill: boolean;
    node?: boolean;
    websockets?: boolean;
  };
  web?: { entryUrl: string; cssUrl?: string };
}
export interface PluginPrincipal {
  id: string;
  role: 'admin' | 'user';
  metadata?: Record<string, unknown>;
}
export type PluginResourceAction = 'read' | 'write' | 'manage';
export type PluginSessionAction = 'read' | 'reply' | 'manage' | 'mention' | 'fork-readonly';
export interface PluginRuntimeRoot {
  agent: Agent;
  label: string;
  sourcePrefix: string;
  rootDir: string;
  identityNamespace: Agent;
}
export interface PluginResourceDescriptor {
  type: string;
  id: string;
  ownerId?: string;
  scopeKey?: string;
}
export interface PluginRouteOptions {
  /**
   * Allow authenticated `role: 'user'` principals to reach this plugin's routes.
   * Plugins enabling this MUST enforce `host.authorizeResource(...)` on every resource operation.
   * Defaults to `false` (admin-only, fail-closed).
   */
  allowUserPrincipals?: boolean;
  /**
   * Optional plugin-scoped request authenticator (e.g. short-lived capability tokens).
   * Only consulted on routes registered by this plugin when standard Pier auth did not identify a caller.
   * Never grants access to Core routes or other plugins.
   */
  authenticateRequest?: (request: unknown) => boolean | Promise<boolean>;
  /**
   * Optional explicit routes registered by this plugin that may be invoked through `host.requestAs(...)`.
   * Paths are relative to `/api` (e.g. `/example/items/:id/action`) and must match routes actually registered by this plugin.
   */
  allowRequestAs?: readonly {
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    path: string;
  }[];
}
export interface PluginWorkspaceInfo {
  id: string;
  role: 'hub' | 'node';
  hubId?: string;
}
export interface PluginSubject {
  id: string;
  role: 'admin' | 'user';
  metadata?: Record<string, unknown>;
}
export interface PluginRequestAsInput {
  origin: 'human' | 'automation';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  payload?: object;
}
export interface PluginEventWatchOptions {
  types: readonly string[];
  after?: { epoch: string; cursor: number };
}
export interface PluginEventBatch {
  epoch: string;
  cursor: number;
  reset: boolean;
  events: readonly PierEvent[];
}
export interface PluginAttentionContext {
  principal?: PluginPrincipal;
  sessionIds?: readonly string[];
  request?: unknown;
}
export type PluginAttentionProvider = (
  ctx: PluginAttentionContext,
) => Promise<AttentionItem[]> | AttentionItem[];
export interface PluginEventInput {
  type: string;
  resourceId?: string;
  sessionId?: string;
  ownerId?: string;
  payload?: Record<string, unknown>;
}
export interface ListDevicesOptions {
  /** Optional HTTP request used to apply multi-tenant caller scoping. */
  request?: unknown;
  /** Optional owner filter for remote devices. */
  ownerId?: string;
}
export interface CallDevicePluginOptions {
  /** Optional HTTP request used for multi-tenant device authorization. */
  request?: unknown;
  /** Optional RPC timeout in milliseconds (default 30_000). */
  timeoutMs?: number;
  /** Optional AbortSignal to cancel waiting for the RPC result. */
  signal?: AbortSignal;
}
export interface OpenDeviceStreamOptions {
  /** Target plugin ID on the device (defaults to the calling plugin's own ID). */
  pluginId?: string;
  /** Stream handler type registered via `node()`'s `registerStreamHandler(streamType, ...)`. */
  streamType: string;
  /** Optional small JSON-serializable parameters passed to the Node stream handler (<= 64 KiB). */
  params?: Record<string, unknown>;
  /** Backpressure high-water mark in bytes (default 512 KiB, range 4 KiB .. 8 MiB). */
  maxBufferedBytes?: number;
  /** Idle timeout in milliseconds before reclaiming an inactive tunnel (default 300_000; 0 disables). */
  idleTimeoutMs?: number;
  /** Connection handshake timeout in milliseconds for remote outbound tunnels (default 15_000). */
  connectTimeoutMs?: number;
  /** Optional HTTP request used for multi-tenant device authorization. */
  request?: unknown;
  /** Optional AbortSignal to abort stream establishment. */
  signal?: AbortSignal;
}
export interface PluginStreamTicketOptions {
  /** Authenticated HTTP request used to bind the ticket to the caller principal. */
  request?: unknown;
  /** Explicit principal when minting from a non-HTTP server context. */
  principal?: PluginPrincipal;
  /** Optional plugin-owned resource descriptor enforced against `authorizeResource`. */
  resource?: PluginResourceDescriptor;
  /** Optional device ID; when bound, device disconnect closes any active WS using this ticket. */
  deviceId?: string;
  /** Optional small JSON-safe plugin metadata attached to the one-time ticket. */
  metadata?: Record<string, unknown>;
  /** One-time ticket TTL in milliseconds (default 30_000, max 30_000). */
  ttlMs?: number;
}
export interface IssuedPluginStreamTicket {
  ticket: string;
  expiresAt: string;
  ttlMs: number;
}
export interface ConsumedPluginStreamTicket {
  pluginId: string;
  principal: PluginPrincipal;
  resource?: PluginResourceDescriptor;
  deviceId?: string;
  metadata?: Readonly<Record<string, unknown>>;
  issuedAt: number;
  expiresAt: number;
}
export interface PluginWebSocketAuthorizeContext {
  readonly request: unknown;
  readonly principal: PluginPrincipal;
  readonly ticket?: ConsumedPluginStreamTicket;
  authorizeResource(
    action: PluginResourceAction,
    resource: PluginResourceDescriptor,
  ): Promise<boolean>;
}
export interface PluginWebSocketOptions {
  /**
   * Allow authenticated `role: 'user'` principals to connect to this WebSocket route.
   * Defaults to `false` (admin-only, fail-closed). External share tokens are always rejected with 403.
   */
  allowUserPrincipals?: boolean;
  /**
   * Require a one-time short-lived stream ticket (`?ticket=...`) on upgrade (default `true`).
   * Long-lived tokens in URL query parameters are ALWAYS rejected regardless of this option.
   */
  requireTicket?: boolean;
  /** Query parameter name carrying the one-time stream ticket (default `'ticket'`). */
  ticketQueryParam?: string;
  /** Resource action checked when a ticket carries a `resource` for a `role: 'user'` caller (default `'read'`). */
  resourceAction?: PluginResourceAction;
  /** Permit connecting even if `ticket.deviceId` is currently offline (default `false`). */
  allowOfflineDevice?: boolean;
  /** Optional per-connection authorization hook invoked before HTTP 101 upgrade. Return `false` to reject with 403. */
  authorize?: (ctx: PluginWebSocketAuthorizeContext) => boolean | Promise<boolean>;
}
export interface PierPluginWebSocketConnection {
  /** Underlying `ws.WebSocket` instance for this upgraded client connection. */
  readonly socket: unknown;
  /** Underlying Fastify upgrade request. */
  readonly request: unknown;
  /** Authenticated caller principal (admin or user; never a share guest). */
  readonly principal: PluginPrincipal;
  /** Consumed one-time ticket payload, when authenticated via stream ticket. */
  readonly ticket?: ConsumedPluginStreamTicket;
  /** Bound device ID (from ticket or `bindDevice`), if any. */
  readonly deviceId?: string;
  /** Aborted when the socket closes, is revoked, its bound device disconnects, or the Hub shuts down. */
  readonly signal: AbortSignal;
  /** Immediately close/revoke this WebSocket connection. */
  close(code?: number, reason?: string): void;
  /** Register a close/revocation callback (invoked at most once; immediately if already closed). */
  onClose(
    listener: (info: { code?: number; reason?: string; revoked: boolean }) => void,
  ): () => void;
  /** Dynamically associate this connection with a deviceId so device offline closes it immediately. */
  bindDevice(deviceId: string): void;
}
export type PierPluginWebSocketHandler = (
  connection: PierPluginWebSocketConnection,
) => void | Promise<void>;
export interface PluginWebSocketHandle {
  /** Immediately close active connections matching `filter` (or all active connections if omitted). */
  revoke(
    filter?: (info: {
      principal: PluginPrincipal;
      deviceId?: string;
      metadata?: Readonly<Record<string, unknown>>;
    }) => boolean,
    reason?: string,
  ): number;
  /** Current number of active connections on this registered WebSocket route. */
  activeCount(): number;
}
export interface PluginSqlQueryResult<
  TRow extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly rows: readonly TRow[];
  readonly rowCount?: number | null;
}

export interface PluginSqlExecutor {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PluginSqlQueryResult<TRow>>;
}

/**
 * Controlled Hub-managed PostgreSQL execution context passed to plugins when the Hub
 * is configured with PostgreSQL storage. Undefined when the Hub uses default local SQLite.
 */
export interface PluginPostgresDatabaseContext {
  readonly driver: 'postgres';
  /** Validated PostgreSQL schema identifier (e.g. `'public'` or custom `PIER_DATABASE_SCHEMA`). */
  readonly schema: string;
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PluginSqlQueryResult<TRow>>;
  transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
}

export type HumanSendLifecycleEvent = { sessionId: string; requestId: string } & (
  | { phase: 'dispatching'; textPreview: string; delivery?: 'start' | 'steer' | 'queue' }
  | { phase: 'delivered'; receipt: Receipt; delivery?: 'start' | 'steer' | 'queue' }
  | { phase: 'failed'; code: string; deliveryUnknown?: boolean }
);
export type PluginOperationRecord = Pick<
  Operation,
  'requestId' | 'sessionId' | 'state' | 'receipt' | 'error'
>;
export interface TrustedCallerSession {
  requestId: string;
  sessionId?: string;
  restrictedPluginId: string;
  access?: PierMcpAccess;
}
export type SessionCreationHook = (input: {
  requestId: string;
  agent: Agent;
  cwd: string;
  text: string;
  pluginData?: Record<string, unknown>;
}) => { text: string; restrictedMcp: true } | undefined;
export interface PierPluginServerHost {
  readonly stateDir: string;
  readonly options: Readonly<Record<string, unknown>>;
  /** Current workspace identity and role (`hub` or paired `node`). */
  workspace(): PluginWorkspaceInfo;
  /** Subscribe to runtime workspace role transitions (join/leave hub). */
  onWorkspaceChange(listener: (ws: PluginWorkspaceInfo) => void): () => void;
  /** Derive a durable workspace subject reference from an authenticated request (never guests or webhooks). */
  captureSubject(request: unknown): PluginSubject | undefined;
  /** Execute an allowlisted internal Pier HTTP request scoped to a previously captured subject. */
  requestAs<T = unknown>(subject: PluginSubject, input: PluginRequestAsInput): Promise<T>;
  /** Subscribe to durable EventStore batches (native and plugin.* events) with cursor replay/reset semantics. */
  watchEvents(
    options: PluginEventWatchOptions,
    consume: (batch: PluginEventBatch) => void | Promise<void>,
  ): () => void;
  /**
   * Optional Hub-managed PostgreSQL context when the Hub is backed by PostgreSQL.
   * When undefined, plugins retain zero-config local `node:sqlite` persistence.
   */
  readonly database?: PluginPostgresDatabaseContext;
  registerAgentTool(tool: PluginAgentToolDefinition): void;
  /** Mount extension HTTP routes inside the authenticated Pier /api scope. */
  registerRoutes(register: (api: unknown) => void, options?: PluginRouteOptions): void;
  /**
   * Mount a plugin-scoped WebSocket endpoint at `/api/plugins/<pluginId>/<path>` with enforced
   * Origin checks, one-time 30s WS tickets, multi-tenant ACL isolation, and revocation/offline teardown.
   */
  registerWebSocket(
    path: string,
    handler: PierPluginWebSocketHandler,
    options?: PluginWebSocketOptions,
  ): PluginWebSocketHandle;
  /** Mint a one-time short-lived (<= 30s) stream ticket scoped to this plugin. */
  issueStreamTicket(options?: PluginStreamTicketOptions): IssuedPluginStreamTicket;
  /** Atomically consume a one-time stream ticket belonging to this plugin (returns undefined if invalid/expired/reused). */
  consumeStreamTicket(ticket: string): ConsumedPluginStreamTicket | undefined;
  /** List the local Hub and paired remote devices with online state, announced `plugins`, and capabilities. */
  listDevices(options?: ListDevicesOptions): Promise<PierPluginDeviceInfo[]>;
  /** Read-only workspace role of this daemon (`'hub'` standalone/center vs `'node'` joined to a Hub). */
  getWorkspaceRole(): Promise<PluginWorkspaceRole>;
  /**
   * Invoke a `node()`-registered plugin RPC method on the local Hub or a paired remote DeviceNode.
   * Local and remote devices share the exact same contract.
   */
  callDevicePlugin<TResult = unknown>(
    deviceId: string,
    pluginId: string,
    method: string,
    params?: unknown,
    options?: CallDevicePluginOptions,
  ): Promise<TResult>;
  /**
   * Open an on-demand duplex data stream to a `node()`-registered stream handler on the local Hub
   * (in-memory direct pair) or a remote DeviceNode (dedicated outbound WSS tunnel at `/api/device-stream`).
   */
  openDeviceStream(deviceId: string, options: OpenDeviceStreamOptions): Promise<PierDeviceStream>;
  /** Read the authenticated caller principal for a route request, if present. */
  getRequestPrincipal(request: unknown): PluginPrincipal | undefined;
  /** Only returned for a daemon-authenticated session credential scoped to this plugin. */
  getTrustedCallerSession?(request: unknown): TrustedCallerSession | undefined;
  /** Recover the public ID only for a creation scoped to this plugin. */
  readCreatedSessionId?(requestId: string): string | undefined;
  /** Enforce the daemon's project visibility policy on a local directory before accessing it. */
  authorizeDirectory?(cwd: string): void;
  /**
   * Authorize a route request against a plugin-owned resource. The host automatically attaches `pluginId`.
   * Standalone/admin callers return `true`; `role: 'user'` callers pass when `resource.ownerId === principal.id`,
   * otherwise deferring to the Hub's `authorizeResource` policy (fail-closed when absent or false).
   */
  authorizeResource(
    request: unknown,
    action: PluginResourceAction,
    resource: PluginResourceDescriptor,
  ): Promise<boolean>;
  /** Authorize a route request against a specific session using the host's session ACL policy. */
  authorizeSession(
    request: unknown,
    action: PluginSessionAction,
    sessionId: string,
  ): Promise<boolean>;
  /** List sessions visible to the caller of `request` (filtered by principal ownership / ACL). */
  listSessionsForRequest(request: unknown): Promise<SessionList>;
  /** Read-only public metadata of configured and extension providers (zero secrets). */
  listProviders(): ProviderProfile[];
  /** Read-only profile root directories of loaded local runtime bindings. */
  listRuntimeRoots(): PluginRuntimeRoot[];
  /** Register an attention provider merged into the unified `GET /api/attention` feed. */
  registerAttentionProvider(provider: PluginAttentionProvider): void;
  /** Publish metadata only. Never include content, paths, credentials or tool arguments/results. */
  emitPluginEvent(event: PluginEventInput): void;
  /** Observe committed plugin events, including those emitted by this plugin. */
  onPluginEvent?(listener: (event: PierEvent) => void): () => void;
  /** Observe completed HTTP agent tool calls without their inputs or results. */
  onAgentToolCall?(listener: (event: AgentToolCallEvent) => void): () => void;
  /** Subscribe to Pier's durable native event stream (running/idle/approval/failed transitions). */
  onEvent(listener: (event: PierEvent, meta: { cwd: string }) => void): () => void;
  /** Notified when a human directly posts a message to a session (excludes automated callbacks and agent tools). */
  onHumanSend(listener: (sessionId: string) => void): () => void;
  /** Observe human delivery attempts and their journal outcomes, keyed by request ID. */
  onHumanSendLifecycle(listener: (event: HumanSendLifecycleEvent) => void): () => void;
  /** Undefined only when no operation was recorded. Lookup and authorization failures propagate. */
  readOperation(requestId: string): Promise<PluginOperationRecord | undefined>;
  /** Notified after a new native session is created (local or remote). */
  onSessionCreated(
    listener: (info: {
      sessionId: string;
      agent: Agent;
      cwd: string;
      deviceId?: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
    }) => void | Promise<void>,
  ): () => void;
  /** Opt a local web creation into only this plugin's tools on MCP-capable runtimes. */
  registerSessionCreationHook?(hook: SessionCreationHook): void;
  /** Validate the plugin’s creation data before dispatch. Return unmodified text for unrelated sessions. */
  registerCreatePromptContributor(
    contributor: (input: {
      text: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
      request?: unknown;
    }) => Promise<string> | string,
  ): void;
  /**
   * Optional opt-in prompt transformer invoked before dispatching a non-guest message to an existing session.
   * Extensions MUST keep non-participating sessions untouched and use onDelivered for idempotent one-time markers.
   */
  registerSendPromptContributor(
    contributor: (input: {
      sessionId: string;
      text: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      isHumanSend: boolean;
    }) =>
      | Promise<{ text: string; onDelivered?(): void | Promise<void> }>
      | { text: string; onDelivered?(): void | Promise<void> },
  ): void;
  /** Optional catalog revision bump so connected SSE clients refresh extension metadata cleanly. */
  notifyWorkspaceChange(): void;
  listSessions(): Promise<SessionList>;
  readSession(sessionId: string, recentTurns?: number): Promise<Detail>;
  /** Read the source-owned configuration for a new child without exposing transcript content. */
  readSessionConfiguration(
    sessionId: string,
  ): Promise<Pick<Detail, 'session' | 'provider' | 'replySelection'>>;
  /** Inspect creation capabilities (such as Pier MCP support) for a target runtime on local or remote device. */
  creationCapabilities(
    agent: Agent,
    deviceId?: string,
  ): Promise<{ pierMcp: boolean }> | { pierMcp: boolean };
  /** Inspect supported permission modes for a target runtime on local or remote device. */
  permissionModes(
    agent: Agent,
    deviceId?: string,
  ): Promise<readonly PermissionMode[]> | readonly PermissionMode[];
  /** Dispatch a system-originated callback message to a local or remote session without triggering human takeover. */
  sendSystemMessage(sessionId: string, text: string, requestId: string): Promise<Receipt>;
  /** Create a local or remote native session via Pier's standard creation pipeline. */
  createSession(input: {
    deviceId?: string;
    agent: Agent;
    cwd: string;
    text: string;
    requestId: string;
    pierMcp?: PierMcpAccess;
    /** Request a new, independent credential for this plugin's tools only. Local sessions only. */
    restrictedMcp?: boolean;
    settings?: ReplySettings;
    pluginData?: Record<string, unknown>;
    request?: unknown;
  }): Promise<Receipt>;
  log(
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ): void;
}
export type PierPluginHost = PierPluginServerHost;

export interface PierWebState {
  sessions: readonly Session[];
  selectedSessionId?: string;
  devices: readonly { id: string; name: string; online: boolean }[];
  catalogRevision?: number;
  runtimes: readonly RuntimeSource[];
  dismissals?: Readonly<Record<string, string>>;
}
export interface SidebarSessionPill {
  label: string;
  tone?: 'neutral' | 'active' | 'warning' | 'danger' | 'muted';
  title?: string;
}
export type SidebarSessionActionIcon =
  | 'close'
  | 'check'
  | 'archive'
  | 'restore'
  | 'folder'
  | 'more'
  | 'star'
  | 'pencil'
  | 'logout';
export interface SidebarSessionAction {
  label: string;
  title?: string;
  icon?: SidebarSessionActionIcon;
  testId?: string;
  onClick(): void;
}
export interface SidebarSessionMenuItem {
  id: string;
  label: string;
  description?: string;
  icon?: SidebarSessionActionIcon;
  indent?: number;
  tone?: 'default' | 'danger';
  disabled?: boolean;
  dividerBefore?: boolean;
  children?: readonly SidebarSessionMenuItem[];
  onSelect?(): void;
}
export interface SidebarSessionRowOptions {
  session: Session;
  pills?: readonly SidebarSessionPill[];
  indent?: number;
  muted?: boolean;
  subtitle?: string;
  subtitleTitle?: string;
  action?: SidebarSessionAction;
  quickAction?: SidebarSessionAction;
  menuItems?: readonly SidebarSessionMenuItem[];
}
export interface SidebarSessionRowHandle {
  update(options: SidebarSessionRowOptions): void;
  dispose(): void;
}
// Resolve the DOM constructor even when a bundled adapter inlines React's empty HTMLElement interface.
type PierWebContainer = InstanceType<typeof globalThis.HTMLElement>;

export interface PierSidePaneClient {
  request<T = unknown>(path: string, init?: RequestInit): Promise<T>;
  readArtifact?(
    sessionId: string,
    filePath: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionArtifact>;
}
export interface PierComposerContextImage {
  name: string;
  mimeType: string;
  dataUrl: string;
}
export interface PierComposerContextPayload {
  text?: string;
  markdown?: string;
  images?: readonly PierComposerContextImage[];
  focus?: boolean;
  sessionId?: string;
}
export interface PierWebCommand {
  id: string;
  title: string;
  subtitle?: string;
  shortcut?: string;
  group?: string;
  when?: () => boolean;
  run: () => void | Promise<void>;
}
export interface PierRegisteredCommand extends PierWebCommand {
  key: string;
  pluginId: string;
}
export interface PierSidePaneContext {
  sessionId?: string;
  deviceId?: string;
  cwd?: string;
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  isActive: boolean;
  close(): void;
  /** Safely append draft text/markdown or draft image attachments to the session composer and focus it. Never auto-sends. */
  appendComposerContext(payload: PierComposerContextPayload): Promise<void>;
  /** Register a global workspace command (automatically disposed when this pane unmounts). */
  registerCommand(command: PierWebCommand): () => void;
}
export type PierSidePaneVisibilityContext = Pick<
  PierSidePaneContext,
  'sessionId' | 'deviceId' | 'cwd' | 'locale' | 'theme'
>;
export type PierSidePaneCleanup =
  | (() => void)
  | { update?(ctx: PierSidePaneContext): void; dispose?(): void }
  | void;
export interface PierSidePaneTabRegistration {
  id: string;
  title: string;
  icon?: string;
  order?: number;
  keepMounted?: boolean;
  isVisible?(ctx: PierSidePaneVisibilityContext): boolean;
  /**
   * Optional reactive visibility watcher invoked when the active visibility context changes.
   * Call `notify()` when asynchronous capability probes resolve so the host re-evaluates `isVisible(ctx)`.
   */
  watchVisibility?(ctx: PierSidePaneVisibilityContext, notify: () => void): (() => void) | void;
  mount(container: PierWebContainer, ctx: PierSidePaneContext): PierSidePaneCleanup;
}
export interface PierWorkspaceViewContext {
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  isEn: boolean;
  theme: 'light' | 'dark';
  isActive: boolean;
  selectSession(id: string): void;
  openSidePaneTab(tabId: string): void;
  navigateView(viewId: string): void;
}
export type PierWorkspaceViewCleanup =
  | (() => void)
  | { update?(ctx: PierWorkspaceViewContext): void; dispose?(): void }
  | void;
export interface PierWorkspaceViewRegistration {
  id: string;
  title: string | { zh: string; en: string };
  description?: string | { zh: string; en: string };
  icon?: string;
  order?: number;
  /**
   * Optional placement hint in the primary navigation rail.
   * `'primary'` (default) shows directly in the top primary view strip;
   * `'secondary'` groups lower-frequency views into the rail's overflow "More" menu and command palette.
   */
  placement?: 'primary' | 'secondary';
  keepMounted?: boolean;
  mount(container: PierWebContainer, ctx: PierWorkspaceViewContext): PierWorkspaceViewCleanup;
}
export interface PierWebSlotContexts {
  'home.attention': { isEn: boolean; locale: 'zh' | 'en' };
  'home.context-pills': {
    supportsPierMcp?: boolean;
    pluginData: Record<string, unknown>;
    setPluginData(value: unknown): void;
    busy: boolean;
    enableMcp(): void;
    disableMcp?(): void;
    isEn: boolean;
    locale: 'zh' | 'en';
    cwd?: string;
    agent?: Agent;
    deviceId?: string;
    text?: string;
  };
  'settings.plugin': { isEn: boolean };
  'sidebar.top': {
    sessions: readonly Session[];
    selectedSessionId?: string;
    search: string;
    triage: string;
    hasActiveFilter: boolean;
    isEn: boolean;
    grouped: boolean;
    dismissals?: Readonly<Record<string, string>>;
    dismissible: ReadonlySet<string>;
    dismiss(session: Session): void;
    mountSessionRow(
      container: PierWebContainer,
      options: SidebarSessionRowOptions,
    ): SidebarSessionRowHandle;
  };
  'session.header.actions': { session: Session; isEn: boolean };
  'thread.top': {
    session: Session;
    locale: 'zh' | 'en';
    isEn: boolean;
    theme: 'light' | 'dark';
    canReply: boolean;
    isActive: boolean;
    sendMessage(text: string): Promise<void>;
  };
  'new-session.fields': {
    pluginData: Record<string, unknown>;
    setPluginData(value: unknown): void;
    busy: boolean;
    enableMcp(): void;
  };
  'workbench.sidePane': PierSidePaneContext;
  overlay: Record<string, never>;
}
export type PierWebSlot = keyof PierWebSlotContexts;
export type PierWebMount<C> = (
  container: PierWebContainer,
  context: C,
) => void | { update?(context: C): void; dispose?(): void };
export interface BubblePresentation {
  text: string;
  pills?: Array<{ label: string; title?: string; tone?: string; sessionId?: string }>;
}
export interface MentionRank {
  score: number;
  label?: string;
  search?: string;
  highlight?: boolean;
}
export type MentionRanks = ReadonlyMap<string, MentionRank>;
export interface PierWebPluginHost {
  request<T>(path: string, init?: RequestInit): Promise<T>;
  getState(): PierWebState;
  subscribe(fn: () => void): () => void;
  selectSession(id: string): void;
  openNewSession(opts?: {
    pluginData?: Record<string, unknown>;
    titleHint?: string;
    enableMcp?: boolean;
    sourceSessionId?: string;
  }): void;
  refreshCatalog(): void;
  invalidate(): void;
  /** Re-evaluate registered side-pane tab visibility and metadata (e.g. after async context probes settle). */
  invalidateSidePaneTabs(): void;
  registerSlot<K extends PierWebSlot>(
    name: K,
    mount: PierWebMount<PierWebSlotContexts[K]>,
  ): () => void;
  registerSidePaneTab(tab: PierSidePaneTabRegistration): () => void;
  openSidePaneTab(tabId: string): void;
  registerWorkspaceView(view: PierWorkspaceViewRegistration): () => void;
  openWorkspaceView(viewId: string): void;
  /** Safely append draft text/markdown or draft image attachments to the session composer and focus it. Never auto-sends. */
  appendComposerContext(payload: PierComposerContextPayload): Promise<void>;
  /** Register a global workspace command available to the CommandBar palette and shortcut dispatcher. */
  registerCommand(command: PierWebCommand): () => void;
  /** Return currently registered global workspace commands (filtered by `when()` unless `includeUnavailable` is true). */
  getRegisteredCommands(options?: {
    includeUnavailable?: boolean;
  }): readonly PierRegisteredCommand[];
  registerBubbleTransformer(fn: (text: string) => BubblePresentation): () => void;
  registerMentionRanker(
    fn: (context: {
      excludeSessionId?: string;
      pluginData?: Record<string, unknown>;
      isEn: boolean;
    }) => MentionRanks,
  ): () => void;
  registerSidebarPartitioner(
    fn: (
      sessions: readonly Session[],
      context?: { hasActiveFilter: boolean },
    ) => {
      hiddenSessionIds: Iterable<string>;
      attentionSessionIds?: Iterable<string>;
      searchLabels?: ReadonlyMap<string, string>;
      hasGroups?: boolean;
      suppressStandalone?: boolean;
    },
  ): () => void;
  registerSidebarSessionMenuProvider(
    fn: (
      session: Session,
      context: { isEn: boolean },
    ) => readonly SidebarSessionMenuItem[] | undefined,
  ): () => void;
}
