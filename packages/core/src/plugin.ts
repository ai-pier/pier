import type {
  Agent,
  AttentionItem,
  Detail,
  Operation,
  PermissionMode,
  ProviderProfile,
  PierEvent,
  PierMcpAccess,
  Receipt,
  ReplyImage,
  ReplySettings,
  SessionList,
} from './index.ts';
import type { CliExtensionContext } from './runtime.ts';

import type {
  PierPluginDeviceInfo,
  PierDeviceStream,
  PierNodePluginHost,
  PierNodePluginCleanup,
  PluginRuntimeRoot,
  PluginWorkspaceRole,
} from './plugin-device.ts';
import type {
  PluginEventBatch,
  PluginEventWatchOptions,
  PluginPrincipal,
  PluginRequestAsInput,
  PluginResourceAction,
  PluginResourceDescriptor,
  PluginRouteOptions,
  PluginSessionAction,
  PluginSubject,
  PluginWorkspaceInfo,
} from './plugin-access.ts';
export type * from './plugin-access.ts';
export type * from './plugin-device.ts';
export type * from './plugin-web.ts';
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

/**
 * How a newly created session relates to an existing session.
 * - `fork`: same-runtime native fork of the source session.
 * - `switch-runtime`: cross-runtime continuation (e.g. quota-exhausted child
 *   recreated on another provider/runtime) carrying handoff context.
 * - `create`: ordinary creation with no lineage (also the implicit default).
 */
export type SessionLineageKind = 'fork' | 'switch-runtime' | 'create';

/**
 * Generic, plugin-independent fact emitted when a native session is created
 * (locally or on a paired device). `sourceSessionId` is the durable public ID
 * of the session a fork/runtime-switch was derived from. Plugins may use it to
 * inherit grouping/ownership; core never interprets it itself.
 */
export interface SessionCreatedInfo {
  sessionId: string;
  agent: Agent;
  cwd: string;
  deviceId?: string;
  requestId: string;
  pierMcp?: PierMcpAccess;
  pluginData?: Record<string, unknown>;
  sourceSessionId?: string;
  lineageKind?: SessionLineageKind;
}
/**
 * Generic, read-only contribution of the default permission mode for a session
 * being created. Plugins return a source/canonical mode id; the host maps it to
 * the target runtime catalog without ever escalating privilege. Return
 * `undefined` to abstain. Core never calls a plugin by id and keeps working
 * when no resolver is registered.
 */
export interface DefaultPermissionModeContext {
  agent: Agent;
  cwd: string;
  deviceId?: string;
  requestId?: string;
  /** Explicit caller session resolved from an MCP credential, CLI identity or API field. */
  callerSessionId?: string;
  /** Supervising coordinator session for delegated child creations. */
  supervisorSessionId?: string;
  pluginData?: Record<string, unknown>;
}
export type DefaultPermissionModeResolver = (
  context: DefaultPermissionModeContext,
) => string | undefined | Promise<string | undefined>;
export interface PierPluginServerHost {
  readonly stateDir: string;
  readonly options: Readonly<Record<string, unknown>>;
  /** Current workspace identity and role (`hub` or paired `node`). */
  workspace(): PluginWorkspaceInfo;
  /** Subscribe to workspace changes, including role and session grouping plugin changes. */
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
  onSessionCreated(listener: (info: SessionCreatedInfo) => void | Promise<void>): () => void;
  /** Opt a local web creation into only this plugin's tools on MCP-capable runtimes. */
  registerSessionCreationHook?(hook: SessionCreationHook): void;
  /**
   * Register a generic read-only default permission mode contributor. The host
   * invokes registered resolvers in registration order only when no higher
   * priority source (explicit mode, caller session) resolved one. The core
   * never imports or branches on the registering plugin's identity.
   */
  registerDefaultPermissionModeResolver?(resolver: DefaultPermissionModeResolver): void;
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
  sendSystemMessage(
    sessionId: string,
    text: string,
    requestId: string,
    options?: { images?: readonly ReplyImage[] },
  ): Promise<Receipt>;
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
    /** Caller session whose effective permission mode should be inherited. */
    callerSessionId?: string;
    /** Supervising coordinator session for delegated children. */
    supervisorSessionId?: string;
  }): Promise<Receipt>;
  log(
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ): void;
}
export type PierPluginHost = PierPluginServerHost;
