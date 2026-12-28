import { freshNotice } from './upgrade-state.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { channel } from 'node:diagnostics_channel';
import { CancellationTokenSource, type MessageConnection } from 'vscode-jsonrpc/node';
import {
  agentIdPattern,
  PierError,
  providerWireApis,
  type ProviderWireApi,
  type Session,
  type SessionList,
  type SuggestedOriginSource,
} from '@ai-pier/core';
import {
  pluginIdPattern,
  pluginMethodNamePattern,
  pluginStreamTypePattern,
  type PierDeviceCapabilities,
  type PierDevicePluginDescriptor,
  type PierDeviceStream,
} from '@ai-pier/core/plugin';
import { z } from 'zod';
import { asDevicesStorage, asEventStorage } from './storage/sqlite.ts';
import type { DeviceCatalogSync, EventStorage, EventStoreInput } from './storage/event-types.ts';
import type { DevicesStorage, DevicesStoreInput } from './storage/types.ts';
import {
  maintenanceKindSchema,
  maintenanceSchema,
  catalogUpdateSchema,
  connection,
  deviceCapabilitiesSchema,
  devicePluginDescriptorSchema,
  pierCreationSource,
  runtimeBoundCwdsSchema,
  eventBatchSchema,
  fromRpc,
  hubOrigin,
  listSchema,
  localSessionId,
  rpcError,
} from './device-wire.ts';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MAX_STREAMS_PER_DEVICE,
  normalizeIdleTimeoutMs,
  normalizeMaxBufferedBytes,
  validateStreamParams,
  WebSocketDeviceStream,
} from './device-stream.ts';
import { parseAgentToolCall, type AgentToolCall } from './agent-tools.ts';
import {
  callApplyDeviceAutoUpdate,
  callCheckDeviceAutoUpdate,
  callDeviceAutoUpdateStatus,
} from './device-auto-update-rpc.ts';
import { handleDeviceSessionUpsert } from './device-hub-session-upsert.ts';

const linkDiagnostics = channel('ai-pier.device.link');

export const remotePrefix = (device: string) => `device.${device}.`;
export function remoteSession(device: string, id: string) {
  return remotePrefix(device) + id;
}
export function parseRemote(id: string) {
  const match = /^device\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(.+)$/i.exec(id);
  if (!match || !localSessionId.safeParse(match[2]).success) return;
  return { device: match[1], session: match[2] };
}
interface Link {
  socket: WebSocket;
  rpc: MessageConnection;
  ready: boolean;
  historyWindows?: boolean;
  lazyToolBodies?: boolean;
  creationControls?: boolean;
  sendPermissionPolicy?: boolean;
  autoUpdateRpc?: boolean;
  runtimeBoundCwdsRpc?: boolean;
  artifacts?: boolean;
  creationSources?: z.infer<typeof pierCreationSource>[];
  runtimeWireApis?: Record<string, ProviderWireApi[]>;
  runtimeBoundCwds?: Record<string, string>;
  runtimeForkable?: Record<string, boolean>;
  plugins?: PierDevicePluginDescriptor[];
  capabilities?: PierDeviceCapabilities;
}

export interface PendingDeviceStream {
  readonly ticket: string;
  readonly streamId: string;
  readonly deviceId: string;
  readonly pluginId: string;
  readonly callerPluginId: string;
  readonly streamType: string;
  readonly maxBufferedBytes: number;
  readonly idleTimeoutMs: number;
  readonly expiresAt: number;
  settled: boolean;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
  resolve(stream: PierDeviceStream): void;
  reject(error: Error): void;
}

export const DEVICE_STREAM_TICKET_TTL_MS = 30_000;
const DEFAULT_PLUGIN_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_DEVICE_CALL_TIMEOUT_MS = 120_000;
const MIN_DEVICE_CALL_TIMEOUT_MS = 100;
const MAX_DEVICE_CALL_TIMEOUT_MS = 300_000;

export interface DeviceCallOptions {
  /** Override the default call deadline; clamped to [100ms, 300s]. */
  timeoutMs?: number;
  /** Caller cancellation; aborting cancels the in-flight device request. */
  signal?: AbortSignal;
}

export interface DeviceHubPublicPinResolver {
  (origin: string, originSource?: SuggestedOriginSource): string | undefined;
  activePin?: () => string | undefined;
}

export class DeviceHub {
  private readonly links = new Map<string, Link>();
  private readonly disconnectListeners = new Set<(deviceId: string) => void>();
  private readonly statusListeners = new Set<
    (info: { deviceId: string; online: boolean; ownerId?: string }) => void
  >();
  private readonly pendingStreams = new Map<string, PendingDeviceStream>();
  private readonly activeStreams = new Map<string, Set<WebSocketDeviceStream>>();
  readonly store: DevicesStorage;
  private readonly publicPinSource?: string | DeviceHubPublicPinResolver;
  readonly maxStreamsPerDevice: number;
  private events?: EventStorage;
  constructor(
    store: DevicesStoreInput,
    publicPin?: string | DeviceHubPublicPinResolver,
    maxStreamsPerDevice = DEFAULT_MAX_STREAMS_PER_DEVICE,
  ) {
    this.store = asDevicesStorage(store);
    this.publicPinSource = publicPin;
    this.maxStreamsPerDevice = maxStreamsPerDevice;
  }
  /** Static SPKI pin when configured globally; origin-scoped resolvers require `publicPinForOrigin`. */
  get publicPin(): string | undefined {
    return typeof this.publicPinSource === 'string' ? this.publicPinSource : undefined;
  }
  /** Active TLS SPKI pin currently advertised by this Hub (LAN TLS or static public cert). */
  activePublicPin(): string | undefined {
    if (!this.publicPinSource) return undefined;
    if (typeof this.publicPinSource === 'string') return this.publicPinSource;
    return this.publicPinSource.activePin?.();
  }
  /** Resolve the exact SPKI pin bound to `origin`, or `undefined` when no pin applies. */
  publicPinForOrigin(origin: string, originSource?: SuggestedOriginSource): string | undefined {
    if (!this.publicPinSource) return undefined;
    let normalized: string;
    try {
      normalized = hubOrigin(origin);
    } catch {
      return undefined;
    }
    if (!normalized.startsWith('https:')) return undefined;
    return typeof this.publicPinSource === 'function'
      ? this.publicPinSource(normalized, originSource)
      : this.publicPinSource;
  }
  bindEvents(events: EventStoreInput) {
    this.events = asEventStorage(events);
  }
  peekDeviceOwner(id: string): { readonly known: boolean; readonly ownerId?: string } {
    return this.store.peekOwner ? this.store.peekOwner(id) : { known: false };
  }
  /** Lookup a single remote session from its device's cached snapshot without scanning local adapters. */
  async cachedSession(sessionId: string): Promise<Session | undefined> {
    const ref = parseRemote(sessionId);
    if (!ref) return undefined;
    const device = await this.store.get(ref.device);
    const found = device?.sessions.find((session) => session.id === ref.session);
    return found ? { ...found, id: sessionId } : undefined;
  }
  online(id: string) {
    return this.links.get(id)?.ready === true;
  }
  supportsHistoryWindows(id: string) {
    return this.links.get(id)?.historyWindows === true;
  }
  supportsLazyToolBodies(id: string) {
    return this.links.get(id)?.lazyToolBodies === true;
  }
  supportsCreationControls(id: string) {
    return this.links.get(id)?.creationControls === true;
  }
  supportsArtifacts(id: string) {
    return this.links.get(id)?.artifacts === true;
  }
  supportsPluginCall(id: string) {
    const link = this.links.get(id);
    if (!link?.ready) return false;
    return link.capabilities?.pluginCall === true || (link.plugins?.length ?? 0) > 0;
  }
  supportsDeviceStreams(id: string) {
    const link = this.links.get(id);
    if (!link?.ready) return false;
    return link.capabilities?.deviceStream === true;
  }
  supportsAutoUpdateRpc(id: string) {
    const link = this.links.get(id);
    return link?.ready === true && link.autoUpdateRpc === true;
  }
  deviceAutoUpdateStatus(deviceId: string, options?: DeviceCallOptions) {
    return callDeviceAutoUpdateStatus(this, deviceId, options);
  }
  checkDeviceAutoUpdate(deviceId: string, options?: DeviceCallOptions) {
    return callCheckDeviceAutoUpdate(this, deviceId, options);
  }
  applyDeviceAutoUpdate(
    deviceId: string,
    input?: { force?: boolean },
    options?: DeviceCallOptions,
  ) {
    return callApplyDeviceAutoUpdate(this, deviceId, input, options);
  }
  devicePlugins(id: string): readonly PierDevicePluginDescriptor[] {
    const link = this.links.get(id);
    if (!link?.ready) return [];
    return link.plugins ?? [];
  }
  deviceCapabilities(id: string): PierDeviceCapabilities {
    const link = this.links.get(id);
    if (!link?.ready) return {};
    return {
      ...link.capabilities,
      ...(link.historyWindows !== undefined && { historyWindows: link.historyWindows }),
      ...(link.lazyToolBodies !== undefined && { lazyToolBodies: link.lazyToolBodies }),
      ...(link.creationControls !== undefined && { creationControls: link.creationControls }),
      ...(link.artifacts !== undefined && { artifacts: link.artifacts }),
    };
  }
  onDeviceDisconnect(listener: (deviceId: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }
  onDeviceStatusChange(
    listener: (info: { deviceId: string; online: boolean; ownerId?: string }) => void,
  ): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }
  private notifyDeviceStatus(deviceId: string, online: boolean, ownerId?: string) {
    for (const listener of [...this.statusListeners]) {
      try {
        listener({ deviceId, online, ...(ownerId && { ownerId }) });
      } catch {
        /* isolate device status listener errors */
      }
    }
  }
  activeStreamCount(deviceId?: string): number {
    if (deviceId !== undefined) return this.activeStreams.get(deviceId)?.size ?? 0;
    let total = 0;
    for (const set of this.activeStreams.values()) total += set.size;
    return total;
  }
  pendingStreamCount(deviceId?: string): number {
    if (deviceId === undefined) return this.pendingStreams.size;
    let total = 0;
    for (const pending of this.pendingStreams.values()) {
      if (pending.deviceId === deviceId) total++;
    }
    return total;
  }
  private notifyDeviceDisconnect(id: string) {
    this.teardownDeviceStreams(id, 4001, 'device offline');
    for (const listener of [...this.disconnectListeners]) {
      try {
        listener(id);
      } catch {
        /* isolate disconnect listener errors */
      }
    }
    this.notifyDeviceStatus(id, false);
  }
  private teardownDeviceStreams(id: string, code = 4001, reason = 'device offline') {
    const offlineErr = new PierError('device_offline', '设备连接已中断，数据流已关闭。', 503);
    for (const [ticket, pending] of [...this.pendingStreams.entries()]) {
      if (pending.deviceId !== id) continue;
      this.pendingStreams.delete(ticket);
      if (!pending.settled) {
        pending.settled = true;
        clearTimeout(pending.timer);
        pending.cleanupAbort?.();
        pending.reject(offlineErr);
      }
    }
    const streams = this.activeStreams.get(id);
    if (streams) {
      this.activeStreams.delete(id);
      for (const stream of [...streams]) {
        stream.terminate(code, reason);
      }
    }
  }
  runtimeWireApis(id: string) {
    return this.links.get(id)?.runtimeWireApis;
  }
  runtimeBoundCwds(id: string) {
    return this.links.get(id)?.runtimeBoundCwds;
  }
  runtimeForkable(id: string) {
    return this.links.get(id)?.runtimeForkable;
  }
  supportsRuntimeBoundCwdsRpc(id: string) {
    return this.links.get(id)?.runtimeBoundCwdsRpc === true;
  }
  updateRuntimeBoundCwds(id: string, boundCwds: Record<string, string>) {
    const link = this.links.get(id);
    if (link) link.runtimeBoundCwds = { ...boundCwds };
  }
  pierCreationSources(id: string) {
    return this.links.get(id)?.creationSources ?? [];
  }
  disconnect(id: string) {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    link.rpc.dispose();
    link.socket.terminate();
    this.notifyDeviceDisconnect(id);
  }
  busy(id: string) {
    return this.links.has(id);
  }
  async attach(
    id: string,
    socket: WebSocket,
    executeAgentTool?: (call: AgentToolCall, context?: { ownerId?: string }) => Promise<object>,
  ) {
    if (this.links.has(id)) {
      socket.close(4009, 'device already connected');
      return;
    }
    const rpc = connection(socket);
    const link: Link = { socket, rpc, ready: false };
    this.links.set(id, link);
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, 15000);
    heartbeat.unref();
    socket.on('pong', () => {
      alive = true;
    });
    socket.once('close', () => {
      clearInterval(heartbeat);
      rpc.dispose();
      if (this.links.get(id) === link) {
        this.links.delete(id);
        this.notifyDeviceDisconnect(id);
        void this.store
          .get(id)
          .then((device) => {
            const sessions = device?.sessions ?? [];
            return this.events?.deviceCatalog(id, sessions, sessions, {
              force: true,
              ...(device?.ownerId && { ownerId: device.ownerId }),
            });
          })
          .catch(() => {
            /* Ignore storage errors while shutting down or closing links. */
          });
      }
    });
    rpc.onRequest('device.maintenance', async (input: unknown) => {
      const parsed = z.strictObject({ notice: maintenanceSchema.nullable() }).safeParse(input);
      if (!parsed.success || !link.ready || this.links.get(id) !== link)
        throw rpcError(new PierError('invalid_maintenance', '设备维护预告无效。', 400));
      const notice = parsed.data.notice;
      await this.store.setMaintenance(
        id,
        notice ? { ...notice, at: new Date().toISOString() } : undefined,
      );
      const device = await this.store.get(id);
      if (device)
        await this.events?.deviceCatalog(id, device.sessions, device.sessions, {
          force: true,
          ...(device.ownerId && { ownerId: device.ownerId }),
        });
      return { ok: true };
    });
    rpc.onRequest('catalog', async (params: unknown) => {
      const p = catalogUpdateSchema.safeParse(params);
      if (
        !p.success ||
        !link.ready ||
        this.links.get(id) !== link ||
        !this.events ||
        !(await this.store.get(id))
      ) {
        throw rpcError(new PierError('invalid_catalog', '设备目录无效。', 400));
      }
      await this.saveCatalog(id, p.data.sessions as Session[], p.data.issues, {
        baseline: p.data.eventBaseline,
      });
      return { ok: true };
    });
    rpc.onRequest('session.upsert', async (params: unknown) =>
      handleDeviceSessionUpsert({
        deviceId: id,
        rawParams: params,
        ready: link.ready && this.links.get(id) === link,
        store: this.store,
        events: this.events,
        remoteSessionId: remoteSession,
      }),
    );
    rpc.onRequest('events', async (params: unknown) => {
      const parsed = eventBatchSchema.safeParse(params);
      if (!parsed.success || !link.ready || !this.events)
        throw rpcError(new PierError('invalid_event', '设备事件无效。', 400));
      const rows = parsed.data.rows;
      if (rows.some((row, i) => i > 0 && row.event.cursor <= rows[i - 1].event.cursor))
        throw rpcError(new PierError('invalid_event', '设备事件顺序无效。', 400));
      let device = await this.store.get(id);
      const known = new Set((device?.sessions ?? []).map((s) => s.id));
      if (
        rows.some((row) => !known.has(row.event.sessionId) && row.event.type !== 'session.removed')
      ) {
        const latest = listSchema.parse(await rpc.sendRequest('list', {}));
        device = await this.store.get(id);
        if (this.links.get(id) !== link || !device)
          throw rpcError(new PierError('device_offline', '设备已断开。', 503));
        await this.saveCatalog(id, latest.sessions as Session[], latest.issues);
      }
      const cursor = await this.events.appendDeviceEvents(
        id,
        parsed.data.epoch,
        rows,
        device?.ownerId,
      );
      return { cursor };
    });
    if (executeAgentTool) {
      rpc.onRequest('agent.call', async (input: unknown) => {
        try {
          const device = await this.store.get(id);
          if (!link.ready || this.links.get(id) !== link || !device)
            throw new PierError('device_offline', '设备未连接。', 503);
          return await executeAgentTool(
            parseAgentToolCall(input),
            device.ownerId ? { ownerId: device.ownerId } : undefined,
          );
        } catch (error) {
          throw rpcError(error);
        }
      });
    }
    rpc.listen();
    let stage = 'identity';
    try {
      const hello = z
        .object({
          deviceId: z.string().uuid(),
          hubId: z.string().uuid(),
          version: z.literal(1),
          maintenance: maintenanceSchema.optional(),
          maintenanceKind: maintenanceKindSchema.optional(),
          platform: z.string().min(1).max(64).optional(),
          nodeVersion: z.string().min(1).max(32).optional(),
          historyWindows: z.boolean().optional(),
          lazyToolBodies: z.boolean().optional(),
          creationControls: z.boolean().optional(),
          artifacts: z.boolean().optional(),
          creationSources: z.array(pierCreationSource).max(64).optional(),
          runtimeLabels: z
            .record(z.string().regex(agentIdPattern), z.string().min(1).max(80))
            .optional(),
          runtimeWireApis: z
            .record(z.string().regex(agentIdPattern), z.array(z.enum(providerWireApis)).max(8))
            .optional(),
          runtimeBoundCwds: runtimeBoundCwdsSchema.optional(),
          runtimeForkable: z.record(z.string().regex(agentIdPattern), z.boolean()).optional(),
          plugins: z.array(devicePluginDescriptorSchema).max(64).optional(),
          capabilities: deviceCapabilitiesSchema.optional(),
        })
        .parse(await rpc.sendRequest('identity', {}));
      if (hello.deviceId !== id || hello.hubId !== this.store.id)
        throw new Error('identity mismatch');
      // Legacy nodes require identity({}) with no extra keys. Confirm support
      // only with advertising nodes, before even the initial list response.
      link.sendPermissionPolicy = hello.capabilities?.sendPermissionPolicy === true;
      link.autoUpdateRpc = hello.capabilities?.autoUpdateRpc === true;
      link.runtimeBoundCwdsRpc = hello.capabilities?.runtimeBoundCwdsRpc === true;
      if (
        hello.capabilities?.chunkedRpc ||
        link.sendPermissionPolicy ||
        hello.capabilities?.sessionUpsert
      ) {
        stage = 'capabilities';
        await rpc.sendNotification('capabilities', {
          ...(hello.capabilities?.chunkedRpc && { chunkedRpc: true }),
          ...(link.sendPermissionPolicy && { sendPermissionPolicy: true }),
          sessionUpsert: true,
        });
        if (hello.capabilities?.chunkedRpc) rpc.enableChunkedRpc();
      }
      if (hello.platform || hello.nodeVersion) {
        await this.store.updateMetadata(id, {
          platform: hello.platform,
          nodeVersion: hello.nodeVersion,
        });
      }
      stage = 'catalog';
      const initial = listSchema.parse(await rpc.sendRequest('list', {}));
      if (this.links.get(id) !== link) return;
      stage = 'publish';
      link.historyWindows = hello.historyWindows;
      link.lazyToolBodies = hello.lazyToolBodies;
      link.creationControls = hello.creationControls;
      link.artifacts = hello.artifacts;
      link.runtimeWireApis = hello.runtimeWireApis;
      link.runtimeBoundCwds = hello.runtimeBoundCwds;
      link.runtimeForkable = hello.runtimeForkable;
      link.plugins = hello.plugins?.map((plugin) => ({
        id: plugin.id,
        version: plugin.version,
        ...(plugin.methods && { methods: [...plugin.methods] }),
        ...(plugin.streams && { streams: [...plugin.streams] }),
      }));
      const {
        chunkedRpc,
        pluginCall,
        quotaRequestTimeout,
        deviceStream,
        modelCatalogRefresh,
        sendDeliveryIdentity,
      } = hello.capabilities ?? {};
      link.capabilities = {
        ...(chunkedRpc !== undefined && { chunkedRpc }),
        ...(pluginCall !== undefined && { pluginCall }),
        ...(quotaRequestTimeout !== undefined && { quotaRequestTimeout }),
        ...(deviceStream !== undefined && { deviceStream }),
        ...(modelCatalogRefresh !== undefined && { modelCatalogRefresh }),
        ...(sendDeliveryIdentity !== undefined && { sendDeliveryIdentity }),
      };
      link.creationSources = hello.creationSources?.map((source) => {
        const label = hello.runtimeLabels?.[source.agent];
        return { ...source, ...(label && { label }) };
      });
      const mergedMaintenance = hello.maintenance
        ? {
            ...hello.maintenance,
            ...(hello.maintenanceKind &&
              !hello.maintenance.kind && { kind: hello.maintenanceKind }),
          }
        : undefined;
      await this.store.setMaintenance(
        id,
        mergedMaintenance &&
          freshNotice({
            ...mergedMaintenance,
            at: new Date(Math.min(Date.now(), Date.parse(mergedMaintenance.at))).toISOString(),
          }),
      );
      if (this.links.get(id) !== link) return;
      link.ready = true;
      await this.saveCatalog(id, initial.sessions as Session[], initial.issues, { force: true });
      const connectedDevice = await this.store.get(id);
      this.notifyDeviceStatus(id, true, connectedDevice?.ownerId);
      stage = 'ready';
      await rpc.sendNotification('ready', {
        hubId: this.store.id,
        maintenance: true,
        maintenanceKind: true,
        agentTools: !!executeAgentTool,
        workspaceDiscovery: !!executeAgentTool,
        workspaceSessionCreation: !!executeAgentTool,
        deviceStreams: true,
      });
    } catch (error) {
      linkDiagnostics.publish({
        deviceId: id,
        stage,
        error: error instanceof Error ? error.name : 'unknown',
        ...(error instanceof z.ZodError && {
          issues: error.issues.slice(0, 8).map(({ path, code }) => ({ path, code })),
        }),
      });
      socket.close(1008, 'device handshake failed');
    }
  }
  private async saveCatalog(
    id: string,
    sessions: Session[],
    issues: SessionList['issues'],
    sync: DeviceCatalogSync = {},
  ) {
    const before = await this.store.get(id);
    const old = before?.sessions ?? [];
    await this.store.snapshot(id, sessions, issues);
    const after = await this.store.get(id);
    const ownerId = after?.ownerId ?? before?.ownerId;
    const force = sync.force || JSON.stringify(before?.issues ?? []) !== JSON.stringify(issues);
    await this.events?.deviceCatalog(id, old, after?.sessions ?? [], {
      ...sync,
      force,
      ...(ownerId && { ownerId }),
    });
  }
  async call<T>(
    id: string,
    method: string,
    params: object,
    registerOperation?: () => void | Promise<void>,
    options?: DeviceCallOptions,
  ): Promise<T> {
    const link = this.links.get(id);
    if (!link?.ready || link.socket.readyState !== link.socket.OPEN)
      throw new PierError('device_offline', '设备未连接，无法读取或操作原会话。', 503);
    // A signal already aborted before registration or dispatch is a definite
    // local cancellation: persist no operation record and touch no link.
    if (options?.signal?.aborted)
      throw new PierError('device_call_aborted', '设备调用已取消。', 499);
    // Check the very link that will carry this write, before reserving its ID.
    if (method === 'send' && 'sendPolicy' in params && !link.sendPermissionPolicy)
      throw new PierError(
        'node_upgrade_required',
        '目标设备不支持区分显式权限与继承权限，请升级目标设备上的 Pier 后再发送。',
        409,
      );
    await registerOperation?.();
    const timeoutMs =
      options?.timeoutMs === undefined
        ? DEFAULT_DEVICE_CALL_TIMEOUT_MS
        : Math.max(
            MIN_DEVICE_CALL_TIMEOUT_MS,
            Math.min(MAX_DEVICE_CALL_TIMEOUT_MS, Math.trunc(options.timeoutMs)),
          );
    // A registered operation is a write whose journal record guards against
    // duplicate execution. Once the request has been sent, a deadline or caller
    // abort leaves the delivery outcome unknown, so it must surface through the
    // same delivery_unknown contract as a link drop (journal state "unknown"),
    // never a definite failure that invites a blind resend.
    const operationDispatched = registerOperation !== undefined;
    const dispatchUnknownError = () =>
      new PierError(
        'delivery_unknown',
        '设备操作已发出但未收到确认，送达状态未知；请查询原操作回执，不要重复提交。',
        502,
      );
    const cancellation = new CancellationTokenSource();
    const rpcPromise = link.rpc.sendRequest<T>(method, params, cancellation.token);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    // Set only when this call gives up before the RPC settles (deadline or
    // external abort). The token is cancelled solely on those early-exit paths;
    // a normal response/RPC rejection is already cleaned up by the JSON-RPC
    // layer and must not emit a spurious $/cancelRequest.
    let earlyExit = false;
    try {
      return await new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          earlyExit = true;
          reject(
            operationDispatched
              ? dispatchUnknownError()
              : new PierError('device_call_timeout', '设备响应超时，已取消本次调用。', 504),
          );
        }, timeoutMs);
        timer.unref();
        if (options?.signal) {
          onAbort = () => {
            earlyExit = true;
            reject(
              operationDispatched
                ? dispatchUnknownError()
                : new PierError('device_call_aborted', '设备调用已取消。', 499),
            );
          };
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
        rpcPromise.then(resolve, (error) => {
          try {
            fromRpc(error, operationDispatched);
          } catch (mapped) {
            reject(mapped);
          }
        });
      });
    } finally {
      if (earlyExit) cancellation.cancel();
      cancellation.dispose();
      if (timer) clearTimeout(timer);
      if (onAbort && options?.signal) options.signal.removeEventListener('abort', onAbort);
    }
  }
  async callPlugin<T = unknown>(
    deviceId: string,
    input: {
      pluginId: string;
      callerPluginId: string;
      method: string;
      params?: unknown;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    if (
      !pluginIdPattern.test(input.pluginId) ||
      !pluginIdPattern.test(input.callerPluginId) ||
      !pluginMethodNamePattern.test(input.method)
    ) {
      throw new PierError('invalid_request', '插件调用参数格式无效。', 400);
    }
    if (!(await this.store.get(deviceId))) {
      throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
    }
    const link = this.links.get(deviceId);
    if (!link?.ready || link.socket.readyState !== link.socket.OPEN) {
      throw new PierError('device_offline', '设备未连接，无法调用设备插件。', 503);
    }
    if (!this.supportsPluginCall(deviceId)) {
      throw new PierError(
        'plugin_unavailable_on_device',
        '目标设备版本暂不支持跨设备插件协议，请升级节点或检查插件安装。',
        501,
      );
    }
    const descriptor = link.plugins?.find((item) => item.id === input.pluginId);
    if (!descriptor) {
      throw new PierError(
        'plugin_unavailable_on_device',
        `目标设备未安装或未启用插件 ${input.pluginId}。`,
        501,
      );
    }
    if (descriptor.methods && !descriptor.methods.includes(input.method)) {
      throw new PierError(
        'plugin_method_not_found',
        `目标设备上的插件 ${input.pluginId} 未注册方法 ${input.method}。`,
        404,
      );
    }
    const timeoutMs =
      input.timeoutMs === undefined
        ? DEFAULT_PLUGIN_RPC_TIMEOUT_MS
        : Math.max(100, Math.min(300_000, Math.trunc(input.timeoutMs)));
    if (input.signal?.aborted) {
      throw new PierError('plugin_call_aborted', '跨设备插件调用已取消。', 499);
    }
    const cancellation = new CancellationTokenSource();
    const rpcPromise = link.rpc.sendRequest<T>(
      'plugin.call',
      {
        pluginId: input.pluginId,
        callerPluginId: input.callerPluginId,
        method: input.method,
        ...(input.params !== undefined && { params: input.params }),
      },
      cancellation.token,
    );
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new PierError('plugin_call_timeout', '跨设备插件调用超时。', 504));
        }, timeoutMs);
        timer.unref();
        if (input.signal) {
          onAbort = () =>
            reject(new PierError('plugin_call_aborted', '跨设备插件调用已取消。', 499));
          input.signal.addEventListener('abort', onAbort, { once: true });
        }
        rpcPromise.then(resolve, (err) => {
          try {
            fromRpc(err);
          } catch (mapped) {
            if (mapped instanceof PierError && mapped.code === 'method_not_supported') {
              reject(
                new PierError(
                  'plugin_unavailable_on_device',
                  `目标设备暂不支持插件调用协议（${input.pluginId}）。`,
                  501,
                ),
              );
              return;
            }
            reject(mapped);
          }
        });
      });
    } finally {
      cancellation.cancel();
      cancellation.dispose();
      if (timer) clearTimeout(timer);
      if (onAbort && input.signal) input.signal.removeEventListener('abort', onAbort);
    }
  }
  async openDeviceStream(
    deviceId: string,
    input: {
      pluginId: string;
      callerPluginId: string;
      streamType: string;
      params?: Record<string, unknown>;
      maxBufferedBytes?: number;
      idleTimeoutMs?: number;
      connectTimeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<PierDeviceStream> {
    if (
      !pluginIdPattern.test(input.pluginId) ||
      !pluginIdPattern.test(input.callerPluginId) ||
      !pluginStreamTypePattern.test(input.streamType)
    ) {
      throw new PierError('invalid_request', '设备数据流参数格式无效。', 400);
    }
    if (!(await this.store.get(deviceId))) {
      throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
    }
    const link = this.links.get(deviceId);
    if (!link?.ready || link.socket.readyState !== link.socket.OPEN) {
      throw new PierError('device_offline', '设备未连接，无法建立数据流隧道。', 503);
    }
    if (!this.supportsDeviceStreams(deviceId)) {
      throw new PierError(
        'plugin_unavailable_on_device',
        '目标设备版本暂不支持按需数据流隧道，请升级节点。',
        501,
      );
    }
    const descriptor = link.plugins?.find((item) => item.id === input.pluginId);
    if (!descriptor) {
      throw new PierError(
        'plugin_unavailable_on_device',
        `目标设备未安装或未启用插件 ${input.pluginId}。`,
        501,
      );
    }
    if (descriptor.streams && !descriptor.streams.includes(input.streamType)) {
      throw new PierError(
        'plugin_stream_not_found',
        `目标设备上的插件 ${input.pluginId} 未注册数据流处理器 ${input.streamType}。`,
        404,
      );
    }
    const maxBufferedBytes = normalizeMaxBufferedBytes(input.maxBufferedBytes);
    const idleTimeoutMs = normalizeIdleTimeoutMs(input.idleTimeoutMs);
    const validatedParams = validateStreamParams(input.params);
    if (
      this.activeStreamCount(deviceId) + this.pendingStreamCount(deviceId) >=
      this.maxStreamsPerDevice
    ) {
      throw new PierError('device_stream_limit', '该设备并发数据流隧道数已达上限。', 429);
    }
    if (input.signal?.aborted) {
      throw new PierError('stream_aborted', '建立设备数据流已取消。', 499);
    }
    const connectTimeoutMs = Math.max(
      1_000,
      Math.min(
        DEVICE_STREAM_TICKET_TTL_MS,
        Math.trunc(input.connectTimeoutMs ?? DEFAULT_STREAM_CONNECT_TIMEOUT_MS),
      ),
    );
    const streamId = randomUUID();
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + DEVICE_STREAM_TICKET_TTL_MS;

    return await new Promise<PierDeviceStream>((resolve, reject) => {
      const pending: PendingDeviceStream = {
        ticket,
        streamId,
        deviceId,
        pluginId: input.pluginId,
        callerPluginId: input.callerPluginId,
        streamType: input.streamType,
        maxBufferedBytes,
        idleTimeoutMs,
        expiresAt,
        settled: false,
        timer: setTimeout(() => {
          this.pendingStreams.delete(ticket);
          if (!pending.settled) {
            pending.settled = true;
            pending.cleanupAbort?.();
            reject(
              new PierError('stream_connect_timeout', '等待远端设备建立数据流连接超时。', 504),
            );
          }
        }, connectTimeoutMs),
        resolve: (stream) => {
          if (pending.settled) {
            stream.close(1001, 'duplicate settlement');
            return;
          }
          pending.settled = true;
          clearTimeout(pending.timer);
          pending.cleanupAbort?.();
          resolve(stream);
        },
        reject: (error) => {
          if (pending.settled) return;
          pending.settled = true;
          clearTimeout(pending.timer);
          pending.cleanupAbort?.();
          reject(error);
        },
      };
      pending.timer.unref();
      if (input.signal) {
        const onAbort = () => {
          this.pendingStreams.delete(ticket);
          pending.reject(new PierError('stream_aborted', '建立设备数据流已取消。', 499));
        };
        input.signal.addEventListener('abort', onAbort, { once: true });
        pending.cleanupAbort = () => input.signal?.removeEventListener('abort', onAbort);
      }
      this.pendingStreams.set(ticket, pending);

      link.rpc
        .sendRequest('plugin.openStream', {
          streamId,
          ticket,
          pluginId: input.pluginId,
          callerPluginId: input.callerPluginId,
          streamType: input.streamType,
          ...(Object.keys(validatedParams).length > 0 && { params: validatedParams }),
          maxBufferedBytes,
          idleTimeoutMs,
        })
        .catch((err) => {
          this.pendingStreams.delete(ticket);
          try {
            fromRpc(err);
          } catch (mapped) {
            if (mapped instanceof PierError && mapped.code === 'method_not_supported') {
              pending.reject(
                new PierError(
                  'plugin_unavailable_on_device',
                  '目标设备版本暂不支持按需数据流隧道。',
                  501,
                ),
              );
              return;
            }
            pending.reject(mapped instanceof Error ? mapped : new Error(String(mapped)));
          }
        });
    });
  }
  consumeDeviceStreamTicket(ticket: string, deviceId: string): PendingDeviceStream {
    if (!ticket || typeof ticket !== 'string') {
      throw new PierError('invalid_stream_ticket', '缺少一次性数据流凭证。', 401);
    }
    const pending = this.pendingStreams.get(ticket);
    if (!pending) {
      throw new PierError('invalid_stream_ticket', '一次性数据流凭证无效或已使用。', 401);
    }
    // Consume atomically on first attempt so replays are always rejected.
    this.pendingStreams.delete(ticket);
    if (pending.expiresAt <= Date.now()) {
      pending.reject(new PierError('stream_ticket_expired', '数据流凭证已过期。', 401));
      throw new PierError('invalid_stream_ticket', '一次性数据流凭证已过期。', 401);
    }
    if (pending.deviceId !== deviceId) {
      pending.reject(new PierError('invalid_stream_ticket', '设备身份与数据流凭证不匹配。', 403));
      throw new PierError('invalid_stream_ticket', '设备身份与数据流凭证不匹配。', 403);
    }
    if (!this.online(deviceId)) {
      pending.reject(new PierError('device_offline', '设备控制链路未在线。', 503));
      throw new PierError('device_offline', '设备控制链路未在线。', 503);
    }
    if (this.activeStreamCount(deviceId) >= this.maxStreamsPerDevice) {
      pending.reject(new PierError('device_stream_limit', '该设备并发数据流隧道数已达上限。', 429));
      throw new PierError('device_stream_limit', '该设备并发数据流隧道数已达上限。', 429);
    }
    return pending;
  }
  attachDeviceStream(pending: PendingDeviceStream, socket: WebSocket) {
    if (pending.settled || !this.online(pending.deviceId)) {
      socket.close(4001, 'stream cancelled');
      return;
    }
    let set = this.activeStreams.get(pending.deviceId);
    if (!set) {
      set = new Set();
      this.activeStreams.set(pending.deviceId, set);
    }
    let streamRef: WebSocketDeviceStream | undefined;
    const stream = new WebSocketDeviceStream({
      streamId: pending.streamId,
      deviceId: pending.deviceId,
      pluginId: pending.pluginId,
      streamType: pending.streamType,
      socket,
      maxBufferedBytes: pending.maxBufferedBytes,
      idleTimeoutMs: pending.idleTimeoutMs,
      heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
      onCleanup: () => {
        if (!streamRef) return;
        const current = this.activeStreams.get(pending.deviceId);
        if (current) {
          current.delete(streamRef);
          if (current.size === 0) this.activeStreams.delete(pending.deviceId);
        }
      },
    });
    streamRef = stream;
    set.add(stream);
    pending.resolve(stream);
  }
  async revoke(id: string): Promise<boolean> {
    const removed = await this.store.revoke(id);
    this.links.get(id)?.socket.close(4003, 'device revoked');
    this.notifyDeviceDisconnect(id);
    return removed;
  }
  async close() {
    for (const id of [...this.links.keys()]) {
      this.notifyDeviceDisconnect(id);
    }
    for (const [ticket, pending] of [...this.pendingStreams.entries()]) {
      this.pendingStreams.delete(ticket);
      pending.reject(new PierError('device_offline', '汇总中心正在关闭。', 503));
    }
    for (const streams of [...this.activeStreams.values()]) {
      for (const stream of [...streams]) stream.terminate(1001, 'hub stopping');
    }
    this.activeStreams.clear();
    for (const link of this.links.values()) link.socket.close(1001, 'hub stopping');
    this.links.clear();
  }
}
