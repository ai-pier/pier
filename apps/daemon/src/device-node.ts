import { channel } from 'node:diagnostics_channel';
import type { MessageConnection } from 'vscode-jsonrpc/node';
import WebSocket from 'ws';
import { z } from 'zod';
import {
  PierError,
  type DeviceConnectionError,
  type DeviceConnectionErrorCode,
  type DeviceMaintenance,
  type LocalQuotaService,
  type Session,
  type SessionResolveSyncMode,
} from '@ai-pier/core';
import type { PierPlugin } from '@ai-pier/core/plugin';
import type { PierService } from '@ai-pier/core/service';
import type { AgentToolCall } from './agent-tools.ts';
import type { AutoUpdateScheduler } from './auto-update-scheduler.ts';
import { registerDeviceAutoUpdateHandlers } from './device-auto-update-rpc.ts';
import { deviceNodeIdentity } from './device-node-identity.ts';
import { registerDevicePluginHandlers } from './device-node-plugins.ts';
import { registerDeviceQuotaHandler } from './device-node-quota.ts';
import { deviceRequestHandler, registerDeviceSessionHandlers } from './device-node-requests.ts';
import { AttachmentUploadReceiver } from './session-attachments.ts';
import {
  attachSilenceWatchdog,
  closeSocketCleanly,
  createPrimaryNodeBinding,
  filterRowsForPolicy,
  hubReadyPayloadSchema,
  invokeHubAgentTool,
  normalizeListForWire,
  type DeviceLinkBinding,
} from './device-node-wire-filter.ts';
import { DEFAULT_MAX_STREAMS_PER_DEVICE, WebSocketDeviceStream } from './device-stream.ts';
import {
  classifyDeviceConnectionError,
  deviceConnectionErrorFromHttpStatus,
  sanitizeConnectionOrigin,
} from './device-connection-error.ts';
import { pinnedAgent } from './device-tls.ts';
import {
  connection,
  deviceCapabilitiesSchema,
  fromRpc,
  hubWsUrl,
  maxDeviceFrame,
  rpcFailure,
} from './device-wire.ts';
import { normalizeSessionForWire } from './device-node-wire.ts';
import { canonicalEventRows } from './event-session-ownership.ts';
import type { ModelCatalogCache } from './model-catalog-cache.ts';
import { NodePluginRuntime } from './node-plugin-runtime.ts';
import type { ProviderStore } from './provider-store.ts';
import type { SessionDirectory } from './session-directory.ts';
import type { EventStorage, EventStoreInput } from './storage/event-types.ts';
import { asDevicesStorage, asEventStorage, asJournalStorage } from './storage/sqlite.ts';
import type {
  DevicesStorage,
  DevicesStoreInput,
  JournalStorage,
  JournalStoreInput,
} from './storage/types.ts';
import { localNotice, stripMaintenanceKind } from './upgrade-state.ts';
import type { UplinkPolicyGuard } from './uplink-policy.ts';
import type { WorkspaceRestartManager } from './workspace-restart.ts';

/**
 * Node-side silence watchdog. The hub pings every 15s; the node must tolerate
 * at least two missed ping intervals before declaring a half-open link dead, so
 * the default 45s stays safely above 2 * 15s and only terminates truly silent
 * connections (e.g. a lost FIN after lid close / network switch).
 */
export const DEFAULT_NODE_ACTIVITY_TIMEOUT_MS = 45_000;
const MIN_NODE_ACTIVITY_TIMEOUT_MS = 50;

export interface DeviceNodeOptions {
  quota?: LocalQuotaService;
  autoUpdateScheduler?: AutoUpdateScheduler;
  workspaceRestart?: WorkspaceRestartManager;
  plugins?: readonly PierPlugin[];
  pluginConfigs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  maxStreams?: number;
  /** Override the no-inbound-activity watchdog threshold (tests / tuning). */
  activityTimeoutMs?: number;
  /** Optional custom link binding (used by `UplinkManager` for Multi-Hub channels). */
  binding?: DeviceLinkBinding;
  log?: (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ) => void;
}

/** A node connects outward; all source operations still run in its own local service and journal. */
export class DeviceNode {
  private quota?: LocalQuotaService;
  private autoUpdateScheduler?: AutoUpdateScheduler;
  private workspaceRestart?: WorkspaceRestartManager;
  private readonly store: DevicesStorage;
  private readonly binding: DeviceLinkBinding;
  private policyGuard?: UplinkPolicyGuard;
  private readonly service: PierService;
  private readonly journal: JournalStorage;
  private readonly attachmentReceiver: AttachmentUploadReceiver;
  private readonly providers?: ProviderStore;
  private readonly maxStreams: number;
  private readonly activityTimeoutMs: number;
  private readonly logFn?: DeviceNodeOptions['log'];
  private readonly cwdCache = new Map<string, string>();
  private nodePlugins?: NodePluginRuntime;
  private ownsNodePlugins = false;
  private readonly activeStreams = new Set<WebSocketDeviceStream>();
  private socket?: WebSocket;
  private rpc?: MessageConnection;
  private timer?: NodeJS.Timeout;
  private events?: EventStorage;
  private directory?: SessionDirectory;
  private eventTimer?: NodeJS.Timeout;
  private cursor = 0;
  private catalogRevision = 0;
  private blockedRevision?: number;
  private maintenanceSupported = false;
  private maintenanceKindSupported = false;
  private ready = false;
  private sessionUpsertSupported = false;
  private agentTools = false;
  private workspaceDiscovery = false;
  private workspaceSessionCreation = false;
  private deviceStreams = false;
  private pumping = false;
  private activePump?: Promise<void>;
  private syncChain: Promise<void> = Promise.resolve();
  private syncDepth = 0;
  private closed = false;
  private started = false;
  private attempts = 0;
  private modelCatalog?: ModelCatalogCache;
  private connectionState: 'disconnected' | 'connecting' | 'connected' | 'revoked' = 'disconnected';
  private lastError?: DeviceConnectionError;
  private lastLoggedErrorCode?: DeviceConnectionErrorCode;
  private readonly statusListeners = new Set<
    (state: 'disconnected' | 'connecting' | 'connected' | 'revoked') => void
  >();

  constructor(
    store: DevicesStoreInput,
    service: PierService,
    journal: JournalStoreInput,
    providers?: ProviderStore,
    options?: DeviceNodeOptions,
  ) {
    this.quota = options?.quota;
    this.autoUpdateScheduler = options?.autoUpdateScheduler;
    this.workspaceRestart = options?.workspaceRestart;
    this.store = asDevicesStorage(store);
    this.binding = options?.binding ?? createPrimaryNodeBinding(this.store);
    this.policyGuard = this.binding.policyGuard;
    this.service = service;
    this.journal = asJournalStorage(journal);
    this.attachmentReceiver = new AttachmentUploadReceiver(this.journal.directory, undefined, {
      log: (msg, fields) => this.logFn?.('warn', msg, fields),
    });
    this.providers = providers;
    this.maxStreams = options?.maxStreams ?? DEFAULT_MAX_STREAMS_PER_DEVICE * 2;
    this.activityTimeoutMs =
      options?.activityTimeoutMs === undefined
        ? DEFAULT_NODE_ACTIVITY_TIMEOUT_MS
        : Math.max(MIN_NODE_ACTIVITY_TIMEOUT_MS, Math.trunc(options.activityTimeoutMs));
    this.logFn = options?.log;
    if (options?.plugins?.length) {
      this.nodePlugins = new NodePluginRuntime({
        quota: this.quota,
        deviceId: this.binding.deviceId,
        deviceName: this.store.name,
        stateDir: this.journal.directory,
        plugins: options.plugins,
        pluginConfigs: options.pluginConfigs,
        listRuntimeRoots: () => this.service.runtimeRoots(),
        maxStreams: this.maxStreams,
        log: this.logFn,
      });
      this.ownsNodePlugins = true;
    }
  }

  private setConnectionState(next: 'disconnected' | 'connecting' | 'connected' | 'revoked') {
    if (this.connectionState === next) return;
    this.connectionState = next;
    for (const listener of [...this.statusListeners]) {
      try {
        listener(next);
      } catch {
        /* Isolate listener errors from node transport. */
      }
    }
  }

  async announceMaintenance(notice?: DeviceMaintenance) {
    if (!this.ready || !this.rpc) return 'disconnected';
    if (!this.maintenanceSupported) return 'unsupported';
    const wireNotice = notice
      ? this.maintenanceKindSupported
        ? notice
        : stripMaintenanceKind(notice)
      : null;
    await this.rpc.sendRequest('device.maintenance', { notice: wireNotice });
    return 'acknowledged';
  }

  bindModelCatalog(cache: ModelCatalogCache) {
    if (this.started || this.modelCatalog)
      throw new Error('Model catalog owner must be bound before the device starts');
    this.modelCatalog = cache;
  }

  bindQuota(quota: LocalQuotaService): void {
    if (this.started) throw new Error('Quota dependency must be bound before the device starts');
    if (this.quota && this.quota !== quota)
      throw new Error('Device already has a different quota owner');
    this.quota = quota;
  }

  hasAutoUpdateScheduler(): boolean {
    return Boolean(this.autoUpdateScheduler);
  }

  bindAutoUpdate(scheduler: AutoUpdateScheduler, workspaceRestart?: WorkspaceRestartManager): void {
    if (this.started)
      throw new Error('Auto-update dependency must be bound before the device starts');
    if (this.autoUpdateScheduler && this.autoUpdateScheduler !== scheduler)
      throw new Error('Device already has a different auto-update scheduler');
    this.autoUpdateScheduler = scheduler;
    if (workspaceRestart) this.workspaceRestart = workspaceRestart;
  }

  bindNodePlugins(runtime: NodePluginRuntime) {
    this.nodePlugins = runtime;
    this.ownsNodePlugins = false;
  }

  activeStreamCount(): number {
    return this.activeStreams.size;
  }

  supportsDeviceStreams(): boolean {
    return this.deviceStreams;
  }

  private async ensureNodePlugins(): Promise<void> {
    if (this.nodePlugins) {
      await this.nodePlugins.init();
    }
  }

  private teardownActiveStreams(code = 4001, reason = 'device link closed') {
    for (const stream of [...this.activeStreams]) {
      stream.terminate(code, reason);
    }
    this.activeStreams.clear();
  }
  get deviceId(): string {
    return this.binding.deviceId;
  }
  get deviceName(): string {
    return this.store.name;
  }

  bindEvents(events: EventStoreInput, directory: SessionDirectory) {
    this.events = asEventStorage(events);
    this.directory = directory;
  }

  /**
   * Hot-swap the active channel's policy guard synchronously, clear cached cwds, and
   * immediately tear down active plugin stream tunnels if plugins are no longer allowed.
   */
  updatePolicyGuard(nextGuard: UplinkPolicyGuard): void {
    this.policyGuard = nextGuard;
    this.cwdCache.clear();
    if (!nextGuard.allowsPlugins() && this.activeStreams.size > 0) {
      this.teardownActiveStreams(4003, 'uplink policy denied plugins');
    }
  }

  /**
   * Immediately push the latest policy-filtered local session catalog snapshot to the Hub.
   * Used when uplink allowlists or workspace filters change so revoked sessions vanish right away.
   */
  async pushCatalogSnapshot(): Promise<boolean> {
    const rpc = this.rpc;
    const directory = this.directory;
    if (
      this.closed ||
      !this.ready ||
      !rpc ||
      !directory ||
      this.socket?.readyState !== WebSocket.OPEN
    ) {
      return false;
    }
    return this.runSerializedSync(async () => {
      if (
        this.closed ||
        !this.ready ||
        this.rpc !== rpc ||
        this.socket?.readyState !== WebSocket.OPEN
      ) {
        return false;
      }
      const catalog = await directory.local();
      await rpc.sendRequest(
        'catalog',
        normalizeListForWire(catalog.list, this.policyGuard, this.cwdCache),
      );
      if (this.rpc !== rpc) return false;
      this.catalogRevision = catalog.revision;
      return true;
    });
  }

  /**
   * Immediately replicate a single resolved session to the connected Hub:
   * - Serialized against in-flight `pump()` via `runSerializedSync` so an older
   *   `catalog` snapshot can never overtake `session.upsert` and clobber it.
   * - Respects any attached UplinkPolicyGuard before sending outbound data.
   * - Incremental `session.upsert` RPC when the Hub advertises `sessionUpsert`.
   * - Immediate `pumpOnce()` fallback when connected to an older Hub.
   * - `{ synced: false, syncMode: 'offline' }` when disconnected or filtered.
   */
  async syncSession(
    session: Session,
  ): Promise<{ synced: boolean; syncMode: SessionResolveSyncMode }> {
    const rpc = this.rpc;
    if (this.closed || !this.ready || !rpc || this.socket?.readyState !== WebSocket.OPEN) {
      return { synced: false, syncMode: 'offline' };
    }
    const guard = this.policyGuard;
    if (session.device || (guard && !guard.allowsOutboundSession(session))) {
      return { synced: false, syncMode: 'offline' };
    }
    if (session.cwd) this.cwdCache.set(session.id, session.cwd);
    clearTimeout(this.eventTimer);
    this.eventTimer = undefined;
    return this.runSerializedSync(async () => {
      if (
        this.closed ||
        !this.ready ||
        this.rpc !== rpc ||
        this.socket?.readyState !== WebSocket.OPEN
      ) {
        return { synced: false, syncMode: 'offline' };
      }
      // Re-evaluate against the latest policyGuard after waiting in the serialized queue
      // so a hot-swapped allowlist/workspace downgrade can never leak a queued upsert.
      const currentGuard = this.policyGuard;
      if (session.device || (currentGuard && !currentGuard.allowsOutboundSession(session))) {
        return { synced: false, syncMode: 'offline' };
      }
      if (this.sessionUpsertSupported) {
        try {
          await rpc.sendRequest('session.upsert', { session: normalizeSessionForWire(session) });
          return { synced: true, syncMode: 'incremental' };
        } catch (error) {
          if (this.rpc !== rpc || !this.ready || this.socket?.readyState !== WebSocket.OPEN) {
            return { synced: false, syncMode: 'offline' };
          }
          return fromRpc(error);
        }
      }
      await this.pumpOnce();
      if (
        this.closed ||
        !this.ready ||
        this.rpc !== rpc ||
        this.socket?.readyState !== WebSocket.OPEN
      ) {
        return { synced: false, syncMode: 'offline' };
      }
      return { synced: true, syncMode: 'catalog_pump' };
    });
  }
  status() {
    return this.connectionState;
  }

  lastConnectionError(): DeviceConnectionError | undefined {
    return this.lastError;
  }

  private recordConnectionError(
    classified: DeviceConnectionError,
    deviceId: string,
    origin: string,
  ) {
    this.lastError = classified;
    if (this.lastLoggedErrorCode !== classified.code) {
      this.lastLoggedErrorCode = classified.code;
      this.logFn?.('warn', 'pier.node.connect_failed', {
        deviceId,
        origin: sanitizeConnectionOrigin(origin) ?? '<invalid-origin>',
        code: classified.code,
        message: classified.message,
        ...(classified.httpStatus !== undefined && { httpStatus: classified.httpStatus }),
      });
    }
  }

  private clearConnectionError() {
    this.lastError = undefined;
    this.lastLoggedErrorCode = undefined;
  }

  onStatusChange(
    listener: (state: 'disconnected' | 'connecting' | 'connected' | 'revoked') => void,
  ): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  callAgentTool(call: AgentToolCall): Promise<object> {
    return invokeHubAgentTool(
      this.rpc,
      this.socket,
      {
        ready: this.ready,
        agentTools: this.agentTools,
        workspaceDiscovery: this.workspaceDiscovery,
        workspaceSessionCreation: this.workspaceSessionCreation,
      },
      call,
    );
  }

  async leaveRevoked(force = false) {
    if (!force && this.connectionState !== 'revoked')
      throw new PierError('device_still_paired', '请先在汇总中心移除此设备，等待状态更新。', 409);
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.eventTimer);
    this.eventTimer = undefined;
    const old = this.socket;
    this.socket = undefined;
    this.rpc?.dispose();
    this.rpc = undefined;
    this.ready = false;
    this.sessionUpsertSupported = false;
    this.started = false;
    this.teardownActiveStreams(4001, 'device leaving hub');
    this.clearConnectionError();
    this.setConnectionState('disconnected');
    await closeSocketCleanly(old, 1000, 'device leaving hub');
    await this.store.leave();
  }

  async start() {
    await this.ensureNodePlugins();
    const target = await this.binding.getTarget();
    if (!target || this.started) return;
    if (!this.events || !this.directory)
      throw new Error('The node event store and session directory are required');
    this.started = true;
    this.cursor = await this.binding.eventCursor(
      target.hubId,
      this.events.epoch,
      (await this.events.bounds()).last,
    );
    await this.connect();
  }

  /** Re-establish connection using updated credentials (e.g. after direct re-enrollment). */
  async reconnect() {
    if (this.closed) return;
    await this.ensureNodePlugins();
    if (!this.started) {
      await this.start();
      return;
    }
    const target = await this.binding.getTarget();
    if (!target) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.eventTimer);
    this.eventTimer = undefined;
    const old = this.socket;
    this.socket = undefined;
    this.rpc?.dispose();
    this.rpc = undefined;
    this.ready = false;
    this.sessionUpsertSupported = false;
    this.teardownActiveStreams(4001, 'device reconnecting');
    old?.terminate();
    this.attempts = 0;
    await this.connect();
  }

  private async connect() {
    if (this.closed) return;
    const target = await this.binding.getTarget();
    if (!target || this.closed) return;
    this.setConnectionState('connecting');
    const url = hubWsUrl(target.origin, '/api/device-link');
    const agent = target.pin ? pinnedAgent(target.pin) : undefined;
    const socket = new WebSocket(url, {
      ...(agent && { agent }),
      headers: { Authorization: 'Bearer ' + target.token, 'X-Pier-Device': target.deviceId },
      maxPayload: maxDeviceFrame,
      handshakeTimeout: 10000,
    });
    this.socket = socket;
    const watchdog = attachSilenceWatchdog(socket, {
      timeoutMs: this.activityTimeoutMs,
      minTimeoutMs: MIN_NODE_ACTIVITY_TIMEOUT_MS,
      isCurrent: () => !this.closed && this.socket === socket,
      onTimeout: () => {
        this.logFn?.('warn', 'Device link silent past activity timeout; terminating to reconnect', {
          deviceId: target.deviceId,
          timeoutMs: this.activityTimeoutMs,
        });
      },
    });
    let handledUnexpectedResponse = false;
    socket.on('unexpected-response', (_request, response) => {
      if (this.socket === socket) {
        handledUnexpectedResponse = true;
        const statusCode = response.statusCode ?? 0;
        if (statusCode === 401) {
          this.setConnectionState('revoked');
        }
        this.recordConnectionError(
          deviceConnectionErrorFromHttpStatus(statusCode, target.origin),
          target.deviceId,
          target.origin,
        );
      }
      response.resume();
      socket.terminate();
    });
    socket.on('error', (error) => {
      if (this.socket !== socket || handledUnexpectedResponse) return;
      this.recordConnectionError(
        classifyDeviceConnectionError(error, target.origin),
        target.deviceId,
        target.origin,
      );
    });
    socket.on('open', () => {
      if (this.closed || this.socket !== socket) {
        socket.close();
        return;
      }
      this.attempts = 0;
      this.clearConnectionError();
      const rpc = connection(socket);
      this.rpc = rpc;
      this.handlers(rpc, target.hubId, target.deviceId);
      rpc.listen();
    });
    socket.once('close', () => {
      clearInterval(watchdog);
      agent?.destroy();
      if (this.socket !== socket) return;
      this.rpc?.dispose();
      this.rpc = undefined;
      this.ready = false;
      this.sessionUpsertSupported = false;
      void this.attachmentReceiver.disposeAll();
      this.teardownActiveStreams(4001, 'device link closed');
      clearTimeout(this.eventTimer);
      this.eventTimer = undefined;
      this.socket = undefined;
      if (!this.closed && this.connectionState !== 'revoked') {
        this.setConnectionState('disconnected');
        const wait = Math.min(30000, 500 * 2 ** Math.min(this.attempts++, 6));
        this.timer = setTimeout(() => {
          void this.connect();
        }, wait);
        this.timer.unref();
      }
    });
  }

  private scheduleEvents(ms = 100) {
    if (this.closed || !this.ready || this.eventTimer || this.pumping || this.syncDepth > 0) return;
    this.eventTimer = setTimeout(() => {
      this.eventTimer = undefined;
      void this.pump();
    }, ms);
    this.eventTimer.unref();
  }
  private runSerializedSync<T>(work: () => Promise<T>): Promise<T> {
    this.syncDepth += 1;
    const prev = this.syncChain;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.syncChain = next;
    return prev.then(work).finally(() => {
      this.syncDepth -= 1;
      release();
      if (this.syncDepth === 0) this.scheduleEvents();
    });
  }

  private pump(): Promise<void> {
    if (this.activePump) return this.activePump;
    const run = this.runSerializedSync(() => this.pumpOnce()).finally(() => {
      if (this.activePump === run) this.activePump = undefined;
    });
    this.activePump = run;
    return run;
  }

  private async pumpOnce() {
    const rpc = this.rpc,
      socket = this.socket,
      target = await this.binding.getTarget(),
      events = this.events,
      directory = this.directory;
    if (
      !rpc ||
      !socket ||
      !target ||
      !events ||
      !directory ||
      !this.ready ||
      this.pumping ||
      this.closed
    )
      return;
    this.pumping = true;
    let revision = this.catalogRevision;
    const guard = this.policyGuard;
    try {
      if (this.blockedRevision !== undefined) {
        if (!(await events.catalogAfter(this.blockedRevision))) return;
        this.blockedRevision = undefined;
      }
      const { head, reset, rows: page } = await events.replay(this.cursor);
      if (this.cursor > head) throw new Error('Device event history moved backwards');
      if (reset !== undefined) {
        const catalog = await directory.local();
        revision = catalog.revision;
        await rpc.sendRequest('catalog', {
          ...normalizeListForWire(catalog.list, guard, this.cwdCache),
          eventBaseline: { epoch: events.epoch, cursor: reset },
        });
        if (this.rpc !== rpc) return;
        this.catalogRevision = catalog.revision;
        this.cursor = reset;
        await this.binding.saveEventCursor(target.hubId, events.epoch, this.cursor);
      } else {
        const canonical = await canonicalEventRows(this.service, page);
        const catalog = await events.catalogAfter(this.catalogRevision);
        if (catalog) {
          const latest = directory.scoped(catalog);
          revision = latest.revision;
          await rpc.sendRequest('catalog', normalizeListForWire(latest.list, guard, this.cwdCache));
          if (this.rpc !== rpc) return;
          this.catalogRevision = latest.revision;
        }
        const rows = await filterRowsForPolicy(canonical, this.service, guard, this.cwdCache);
        if (rows.length) {
          await rpc.sendRequest('events', { epoch: events.epoch, rows });
        }
        if (this.rpc !== rpc) return;
        if (page.length) {
          this.cursor = page.at(-1)!.event.cursor;
          await this.binding.saveEventCursor(target.hubId, events.epoch, this.cursor);
        }
      }
    } catch (error) {
      if (this.rpc !== rpc) return;
      const failure = rpcFailure(error);
      if (failure?.code === 'payload_too_large') {
        this.blockedRevision = revision;
        channel('ai-pier.device.sync').publish({
          deviceId: target.deviceId,
          revision,
          cursor: this.cursor,
          code: failure.code,
        });
        return;
      }
      socket.terminate();
    } finally {
      this.pumping = false;
      this.scheduleEvents();
    }
  }

  private handlers(rpc: ReturnType<typeof connection>, hubId: string, deviceId: string) {
    let handshakeNotice: DeviceMaintenance | undefined;
    let sendPermissionPolicy = false;
    this.sessionUpsertSupported = false;
    const node = this;
    rpc.onNotification('capabilities', (input: unknown) => {
      const capabilities = deviceCapabilitiesSchema.safeParse(input);
      if (!capabilities.success) {
        sendPermissionPolicy = false;
        this.sessionUpsertSupported = false;
        this.logFn?.('warn', 'Invalid Hub capability acknowledgement');
        return;
      }
      if (capabilities.data.chunkedRpc === true) rpc.enableChunkedRpc();
      sendPermissionPolicy = capabilities.data.sendPermissionPolicy === true;
      this.sessionUpsertSupported = capabilities.data.sessionUpsert === true;
    });
    rpc.onNotification('ready', (value: unknown) => {
      const ready = hubReadyPayloadSchema.safeParse(value);
      if (!ready.success || ready.data.hubId !== hubId) {
        this.socket?.close(1008, 'hub identity mismatch');
        return;
      }
      if (this.rpc === rpc) {
        this.maintenanceSupported = ready.data.maintenance === true;
        this.maintenanceKindSupported = ready.data.maintenanceKind === true;
        this.ready = true;
        this.blockedRevision = undefined;
        this.agentTools = ready.data.agentTools === true;
        this.workspaceDiscovery = ready.data.workspaceDiscovery === true;
        this.workspaceSessionCreation = ready.data.workspaceSessionCreation === true;
        this.deviceStreams = ready.data.deviceStreams === true;
        this.clearConnectionError();
        this.setConnectionState('connected');
        this.scheduleEvents(0);
        if (this.maintenanceSupported) {
          const publish = async () => {
            const current = localNotice(this.journal.directory, true);
            if (
              current?.at !== handshakeNotice?.at ||
              current?.state !== handshakeNotice?.state ||
              current?.kind !== handshakeNotice?.kind
            )
              await this.announceMaintenance(current);
          };
          void publish().catch((error) =>
            channel('ai-pier.device.maintenance').publish({
              deviceId,
              error: error instanceof Error ? error.name : 'unknown',
            }),
          );
        }
      }
    });
    const serve = deviceRequestHandler(rpc);
    serve('identity', z.object({}).strict(), async () => {
      const guard = this.policyGuard;
      const allowPlugins = guard ? guard.allowsPlugins() : true;
      const allowAutoUpdate = guard ? guard.allowsAutoUpdate() : true;
      if (allowPlugins) await this.ensureNodePlugins();
      const notice = localNotice(this.journal.directory, true);
      handshakeNotice = notice;
      return deviceNodeIdentity(
        deviceId,
        hubId,
        this.service,
        allowPlugins ? (this.nodePlugins?.descriptors() ?? []) : [],
        !!this.modelCatalog,
        notice,
        Boolean(this.autoUpdateScheduler) && allowAutoUpdate,
        allowPlugins,
      );
    });

    registerDeviceAutoUpdateHandlers(serve, {
      getScheduler: () => this.autoUpdateScheduler,
      getWorkspaceRestart: () => this.workspaceRestart,
      get guard() {
        return node.policyGuard;
      },
      logError: (error) =>
        this.logFn?.('error', 'pier.auto_update.rpc_apply_trigger_failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
    });

    registerDevicePluginHandlers(serve, {
      getTarget: () => this.binding.getTarget(),
      maxStreams: this.maxStreams,
      activeStreams: this.activeStreams,
      logFn: this.logFn,
      get guard() {
        return node.policyGuard;
      },
      isReady: () => !this.closed && this.ready,
      getPlugins: async () => {
        await this.ensureNodePlugins();
        return this.nodePlugins;
      },
    });
    if (this.quota) {
      registerDeviceQuotaHandler(serve, this.quota, {
        service: this.service,
        get guard() {
          return node.policyGuard;
        },
      });
    }
    registerDeviceSessionHandlers(serve, {
      get sendPermissionPolicy() {
        return sendPermissionPolicy;
      },
      service: this.service,
      journal: this.journal,
      attachmentReceiver: this.attachmentReceiver,
      providers: this.providers,
      get guard() {
        return node.policyGuard;
      },
      get modelCatalog() {
        return node.modelCatalog;
      },
      get events() {
        return node.events;
      },
    });
    serve('list', z.object({}).strict(), async () => {
      if (!this.directory) throw new Error('The node session directory is required');
      const catalog = await this.directory.local();
      if (this.rpc === rpc && !this.ready) this.catalogRevision = catalog.revision;
      return normalizeListForWire(catalog.list, this.policyGuard, this.cwdCache);
    });
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.eventTimer);
    this.teardownActiveStreams(1001, 'node stopping');
    await this.attachmentReceiver.disposeAll();
    const socket = this.socket;
    this.socket = undefined;
    this.rpc?.dispose();
    this.rpc = undefined;
    this.ready = false;
    this.setConnectionState('disconnected');
    await closeSocketCleanly(socket, 1001, 'node stopping');
    if (this.ownsNodePlugins) {
      await this.nodePlugins?.close();
    }
  }
}
