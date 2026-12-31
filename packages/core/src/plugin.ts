import type {
  Agent,
  AttentionItem,
  Detail,
  Operation,
  PermissionMode,
  PeerMessageReplyMode,
  ProviderProfile,
  PierEvent,
  PierMcpAccess,
  Receipt,
  ReplyImage,
  ReplySettings,
  SessionList,
  ToolBody,
  ToolBodyRef,
} from './index.ts';
import type { CliExtensionContext } from './runtime.ts';

import type {
  PierPluginDeviceInfo,
  PierDeviceStream,
  PierNodePluginHost,
  PierNodePluginCleanup,
  PluginRuntimeRoot,
  PluginScope,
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
import type {
  PluginQuotaOverviewProvider,
  PluginRouteDispatchCheckInput,
  PluginRouteResolveInput,
  PluginRoutingScopeAuthorizer,
} from './plugin-routing.ts';
import type { RoutingDecision } from './routing-schema.ts';
import type {
  ConsumedPluginStreamTicket,
  IssuedPluginStreamTicket,
  PierPluginWebSocketHandler,
  PluginStreamTicketOptions,
  PluginWebSocketHandle,
  PluginWebSocketOptions,
} from './plugin-streams.ts';
import type {
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  SessionHealthProvider,
  SessionHealthSnapshot,
  SessionSuccessionAdapter,
  SessionSuccessionCandidate,
  SessionSuccessionVerificationReceipt,
  SessionSuccessionVerifier,
  SessionSuccessionVerifyInput,
  SessionTargetResolution,
  SessionTargetResolver,
} from './succession.ts';
import type { PluginProviderExtensionContribution } from './plugin-provider.ts';
import type {
  PierPluginWebAsset,
  PierPluginWebSummary,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
  PluginSqlQueryResult,
} from './plugin-summary.ts';
export type * from './plugin-summary.ts';
export type * from './plugin-access.ts';
export type * from './plugin-device.ts';
export type * from './plugin-provider.ts';
export type * from './plugin-routing.ts';
export type * from './plugin-streams.ts';
import type { SessionTopologyInfo } from './topology.ts';
import type { PierPluginCapabilityHost, PluginCapabilityReadContext } from './capabilities.ts';
export type * from './succession.ts';
export * from './topology.ts';
export * from './capabilities.ts';
export { pluginScopes } from './plugin-device.ts';
export type * from './plugin-web.ts';
export * from './plugin-cli-error.ts';
export * from './plugin-tools.ts';
import type { AgentToolCallEvent, PluginAgentToolDefinition } from './plugin-tools.ts';
import type { PierScopedShareHost } from './scoped-share.ts';
export type * from './scoped-share.ts';
export type * from './scoped-projection.ts';
export type * from './scoped-runtime.ts';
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

export interface PierPlugin {
  protocolVersion: typeof pluginProtocolVersion;
  id: string;
  name: string;
  version?: string;
  description?: string;
  /**
   * Optional deployment topology scope (defaults to `'any'`).
   * Declaring `'hub-only'` instructs `NodePluginRuntime` to skip this plugin without
   * executing its `node()` hook while keeping Hub `server()` loading unchanged.
   */
  readonly scope?: PluginScope;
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
  'id' | 'name' | 'version' | 'description' | 'scope'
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
  web?: PierPluginWebSummary;
}
export interface SessionAutomationProtection {
  preventGrouping: boolean;
  preventAutomaticCapture: boolean;
}
export type SessionProtectionProvider = (
  sessionId: string,
) => SessionAutomationProtection | undefined | Promise<SessionAutomationProtection | undefined>;
export type PluginSessionTopologyProvider = (
  ctx?: PluginCapabilityReadContext,
) =>
  | Promise<ReadonlyMap<string, import('./topology.ts').SessionTopologyInfo>>
  | ReadonlyMap<string, import('./topology.ts').SessionTopologyInfo>;
export interface PluginAttentionContext {
  principal?: PluginPrincipal;
  sessionIds?: readonly string[];
  request?: unknown;
}
export type PluginAttentionProvider = (
  ctx: PluginAttentionContext,
) => Promise<AttentionItem[]> | AttentionItem[];
export interface PluginAttentionFilterResult {
  /**
   * Session IDs whose native historical `failed` attention alerts should be suppressed
   * because the plugin considers them settled. Live blocking states (`waiting-approval`,
   * `waiting-input`) and plugin-emitted items are never suppressed.
   */
  suppressedFailureSessionIds?: Iterable<string>;
}
export type PluginAttentionFilter = (
  ctx: PluginAttentionContext,
) => Promise<PluginAttentionFilterResult> | PluginAttentionFilterResult;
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
export type HumanSendLifecycleEvent = {
  sessionId: string;
  requestId: string;
  readonly submissionId?: string;
  readonly principalId?: string;
} & (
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
export type SessionCreationHookResult =
  | { text: string; restrictedMcp: true }
  | { text: string; restrictedMcp?: false; pierMcp?: PierMcpAccess };

export type SessionCreationHook = (input: {
  requestId: string;
  agent: Agent;
  cwd: string;
  text: string;
  pluginData?: Record<string, unknown>;
  pierMcp?: PierMcpAccess;
  supportsPierMcp: boolean;
  settings?: ReplySettings;
}) => Promise<SessionCreationHookResult | undefined> | SessionCreationHookResult | undefined;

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
export type PeerMessageContributor = (input: {
  sessionId: string;
  fromSessionId: string;
  requestId: string;
  replyMode: PeerMessageReplyMode;
  text: string;
}) => { text: string; onAccepted?(): void };

export interface PierPluginServerHost extends PierPluginCapabilityHost {
  readonly stateDir: string;
  readonly options: Readonly<Record<string, unknown>>;
  /** Publish JSON data under a consumer-defined key for the lifetime of this plugin. */
  registerContribution?(key: string, value: unknown): void;
  /** Read snapshots from enabled extensions. Consumers validate their own schema. */
  readContributions?(key: string): readonly { pluginId: string; value: unknown }[];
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
  /** Read-only origin of an internal workspace MCP tool call. Grants no privileges. */
  getMcpCaller?(request: unknown): Readonly<{ sessionId?: string; requestId?: string }> | undefined;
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
  /** Dynamically register in-memory provider definitions/translators; returns an idempotent unregister hook. */
  registerProviderExtension?(contribution: PluginProviderExtensionContribution): () => void;
  /** Invalidate cached provider models and bump workspace catalog revision after dynamic provider changes. */
  notifyProvidersChanged?(providerId?: string): void;
  /** Actual loopback HTTP(S) origin of this daemon once listening, or `undefined` before listen / after close. */
  daemonOrigin?(): string | undefined;
  /** Read-only profile root directories of loaded local runtime bindings. */
  listRuntimeRoots(): PluginRuntimeRoot[];
  /** Register an attention provider merged into the unified `GET /api/attention` feed. */
  registerAttentionProvider(provider: PluginAttentionProvider): void;
  /** Optional generic attention filter hook (e.g. suppressing historical failure alerts on settled sessions). */
  registerAttentionFilter?(filter: PluginAttentionFilter): void;
  /** Read-only merged view of current attention items across core and registered attention providers. */
  listAttention?(ctx?: PluginAttentionContext): Promise<readonly AttentionItem[]>;
  /** Register a generic read-only session topology contributor (groups, lead/member roles, managed children). */
  registerSessionTopologyProvider?(provider: PluginSessionTopologyProvider): void;
  /** Read merged read-only session topology from registered providers (empty map when none registered). */
  readSessionTopology?(
    options?: import('./capabilities.ts').PluginCapabilityReadOptions,
  ): Promise<ReadonlyMap<string, SessionTopologyInfo>>;
  /** Register a generic read-only session automation protection provider (prevents grouping and/or cross-plugin automatic capture). */
  registerSessionProtectionProvider?(provider: SessionProtectionProvider): () => void;
  /** Read merged session automation protection flags across all registered providers. */
  readSessionProtection?(sessionId: string): Promise<SessionAutomationProtection>;
  /** Register a generic retired-session target redirect resolver for non-human traffic. */
  registerSessionTargetResolver?(resolver: SessionTargetResolver): void;
  /** Resolve the active target session across any registered redirect chain (cycle-safe, max 8 hops). */
  resolveSessionTarget?(sessionId: string): Promise<SessionTargetResolution | undefined>;
  /** Register a generic read-only session health snapshot provider. */
  registerSessionHealthProvider?(provider: SessionHealthProvider): void;
  /** Read a generic session health snapshot from registered providers (undefined when none available). */
  readSessionHealth?(sessionId: string): Promise<SessionHealthSnapshot | undefined>;
  /** Register a generic session succession adapter for listing lead candidates and executing atomic cutovers. */
  registerSessionSuccessionAdapter?(adapter: SessionSuccessionAdapter): void;
  /** List lead/coordinating session candidates from all registered succession adapters. */
  listSuccessionCandidates?(): Promise<readonly SessionSuccessionCandidate[]>;
  /** Execute an atomic session succession cutover via registered adapters. */
  executeSessionSuccession?(
    input: ExecuteSessionSuccessionInput,
  ): Promise<ExecuteSessionSuccessionResult>;
  /** Register a post-succession verification check provider. */
  registerSessionSuccessionVerifier?(verifier: SessionSuccessionVerifier): void;
  /** Run all registered post-succession verifiers and return a structured verification receipt. */
  verifySessionSuccession?(
    input: SessionSuccessionVerifyInput,
  ): Promise<SessionSuccessionVerificationReceipt>;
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
  /** Prepare a local web creation before formatting mentions and contributing prompts. */
  registerSessionCreationHook?(hook: SessionCreationHook): void;
  /**
   * Register a generic read-only default permission mode contributor. The host
   * invokes registered resolvers in registration order only when no higher
   * priority source (explicit mode, caller session) resolved one. The core
   * never imports or branches on the registering plugin's identity.
   */
  registerDefaultPermissionModeResolver?(resolver: DefaultPermissionModeResolver): void;
  /** Optional read-only quota overview provider for routing. */
  registerQuotaOverviewProvider?(provider: PluginQuotaOverviewProvider): void;
  /** Read unified read-only quota overview items from registered providers or local quota service (returns `[]` when unavailable). */
  readQuotaOverview?(options?: {
    request?: unknown;
    deviceId?: string;
  }): Promise<readonly import('./quota.ts').QuotaOverviewItem[]>;
  /** Read persisted monotonic session read cursors for a principal (defaults to `'admin'`). */
  readSessionReadCursors?(options?: {
    principalId?: string;
    sessionIds?: readonly string[];
  }): Promise<Record<string, string>>;
  /** Monotonically mark sessions as read for a principal and broadcast change events. */
  markSessionsRead?(
    sessionIds: readonly string[],
    options?: { principalId?: string; readAt?: string },
  ): Promise<Record<string, string>>;
  /** Optional shared routing scope authorizer and ancestor resolver. */
  registerRoutingScopeAuthorizer?(authorizer: PluginRoutingScopeAuthorizer): void;
  /** Resolve a read-only routing recommendation via the daemon's single source of truth. */
  resolveRoute?(request: unknown, input: PluginRouteResolveInput): Promise<RoutingDecision>;
  /** Enforce hard forbid rules (with alias & default gateway resolution) before dispatch. */
  assertDispatchRouteAllowed?(
    request: unknown,
    input: PluginRouteDispatchCheckInput,
  ): Promise<void>;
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
      /** Verified local administrator sending a writable human turn. */
      localAdminInput?: boolean;
    }) =>
      | Promise<{ text: string; onDelivered?(): void | Promise<void> }>
      | { text: string; onDelivered?(): void | Promise<void> },
  ): void;
  /** Enrich structured peer messages before queueing. Commit only on a new delivery or durable enqueue. */
  registerPeerMessageContributor?(contributor: PeerMessageContributor): void;
  /** Optional catalog revision bump so connected SSE clients refresh extension metadata cleanly. */
  notifyWorkspaceChange(): void;
  listSessions(): Promise<SessionList>;
  /** Fresh native inventory for explicit operations that must verify local resource use. */
  listLocalSessions?(): Promise<SessionList>;
  readSession(sessionId: string, recentTurns?: number): Promise<Detail>;
  /** Read full command/input/output payload for a lazy-loaded tool item (local or remote). */
  readToolBody?(sessionId: string, ref: ToolBodyRef): Promise<ToolBody>;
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
    options?: {
      images?: readonly ReplyImage[];
      queueIfBusy?: boolean;
      sendNowIfBusy?: boolean;
      steerIfBusy?: boolean;
      sender?: { kind: 'cron' | 'plugin' | 'system'; label?: string };
      skipTargetRedirect?: boolean;
    },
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
  /** Optional generic host port for registering scoped share providers. */
  readonly scopedShare?: PierScopedShareHost;
  log(
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ): void;
}
export type PierPluginHost = PierPluginServerHost;
