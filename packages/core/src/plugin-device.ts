import type { LocalQuotaService } from './quota-binding.ts';
import type { Agent, TrustDomain } from './index.ts';

export const pluginScopes = ['any', 'hub-only'] as const;
/** Deployment topology scope declared by a PierPlugin v1 package (defaults to `'any'`). */
export type PluginScope = (typeof pluginScopes)[number];

export interface PluginRuntimeRoot {
  agent: Agent;
  label: string;
  sourcePrefix: string;
  rootDir: string;
  identityNamespace: Agent;
  readonly trustDomain?: TrustDomain;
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
  /** Node accepts an optional `timeoutMs` deadline budget in quota RPC params. */
  quotaRequestTimeout?: boolean;
  deviceStream?: boolean;
  historyWindows?: boolean;
  lazyToolBodies?: boolean;
  creationControls?: boolean;
  modelCatalogRefresh?: boolean;
  artifacts?: boolean;
  sendDeliveryIdentity?: boolean;
}
export interface PierPluginDeviceInfo {
  id: string;
  name: string;
  role: 'hub' | 'node';
  local: boolean;
  online: boolean;
  maintenance?: import('./maintenance.ts').DeviceMaintenance;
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
  /** Explicit host-owned persistent quota dependency. */
  readonly quota: LocalQuotaService;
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
