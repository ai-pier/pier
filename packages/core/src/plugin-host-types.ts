import type {
  Agent,
  AttentionItem,
  Operation,
  PeerMessageReplyMode,
  PierMcpAccess,
  Receipt,
  ReplySettings,
} from './index.ts';
import type { PluginCapabilityReadContext } from './capabilities.ts';
import type { PluginPrincipal } from './plugin-access.ts';
import type { SessionTopologyInfo } from './topology.ts';

export interface SessionAutomationProtection {
  preventGrouping: boolean;
  preventAutomaticCapture: boolean;
}

export type SessionProtectionProvider = (
  sessionId: string,
) => SessionAutomationProtection | undefined | Promise<SessionAutomationProtection | undefined>;

export type PluginSessionTopologyProvider = (
  ctx?: PluginCapabilityReadContext,
) => Promise<ReadonlyMap<string, SessionTopologyInfo>> | ReadonlyMap<string, SessionTopologyInfo>;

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
> & {
  kind?: Operation['kind'];
};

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

export interface DispatchProfileOverrideContext {
  readonly role: string;
  readonly matterId?: string;
  readonly recipeId?: string;
  readonly currentProfile?: {
    readonly agent?: Agent;
    readonly provider?: string;
    readonly model?: string;
    readonly effort?: string;
  };
}

export interface DispatchProfileOverrideResult {
  readonly agent?: Agent;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly reason?: string;
}

export type DispatchProfileOverrideProvider = (
  ctx: DispatchProfileOverrideContext,
) => Promise<DispatchProfileOverrideResult | undefined> | DispatchProfileOverrideResult | undefined;
