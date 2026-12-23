import type { ModelCatalogCache } from './model-catalog-cache.ts';
import { deviceNodeIdentity } from './device-node-identity.ts';
import { registerDeviceAutoUpdateHandlers } from './device-auto-update-rpc.ts';
import { registerDeviceQuotaHandler } from './device-node-quota.ts';
import type { AutoUpdateScheduler } from './auto-update-scheduler.ts';
import type { WorkspaceRestartManager } from './workspace-restart.ts';
import type { LocalQuotaService } from '@ai-pier/core';
import { localNotice } from './upgrade-state.ts';
import { canonicalEventRows } from './event-session-ownership.ts';
import { type DeviceMaintenance } from '@ai-pier/core';
import { channel } from 'node:diagnostics_channel';
import type { MessageConnection } from 'vscode-jsonrpc/node';
import { PierError, type Session, type SessionResolveSyncMode } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { PierPlugin } from '@ai-pier/core/plugin';
import { z } from 'zod';
import { asDevicesStorage, asEventStorage, asJournalStorage } from './storage/sqlite.ts';
import type { EventStorage, EventStoreInput } from './storage/event-types.ts';
import type {
  DevicesStorage,
  DevicesStoreInput,
  JournalStorage,
  JournalStoreInput,
} from './storage/types.ts';
import type { ProviderStore } from './provider-store.ts';
import type { SessionDirectory } from './session-directory.ts';
import { pinnedAgent } from './device-tls.ts';
import type { AgentToolCall } from './agent-tools.ts';
import { DEFAULT_MAX_STREAMS_PER_DEVICE, WebSocketDeviceStream } from './device-stream.ts';
import { NodePluginRuntime } from './node-plugin-runtime.ts';
import {
  connection,
  deviceCapabilitiesSchema,
  fromRpc,
  hubWsUrl,
  localSessionId,
  maxDeviceFrame,
  rpcFailure,
} from './device-wire.ts';
import {
  normalizeListForWire,
  normalizeRowsForWire,
  normalizeSessionForWire,
} from './device-node-wire.ts';
import { deviceRequestHandler, registerDeviceSessionHandlers } from './device-node-requests.ts';
import { registerDevicePluginHandlers } from './device-node-plugins.ts';

import WebSocket from 'ws';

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
  private readonly service: PierService;
  private readonly journal: JournalStorage;
  private readonly providers?: ProviderStore;
  private readonly maxStreams: number;
  private readonly activityTimeoutMs: number;
  private readonly logFn?: DeviceNodeOptions['log'];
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
  async announceMaintenance(notice?: DeviceMaintenance) {
    if (!this.ready || !this.rpc) return 'disconnected';
    if (!this.maintenanceSupported) return 'unsupported';
    await this.rpc.sendRequest('device.maintenance', { notice: notice ?? null });
    return 'acknowledged';
  }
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
  private connectionState: 'disconnected' | 'connecting' | 'connected' | 'revoked' = 'disconnected';
  private readonly statusListeners = new Set<
    (state: 'disconnected' | 'connecting' | 'connected' | 'revoked') => void
  >();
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
    this.service = service;
    this.journal = asJournalStorage(journal);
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
        deviceId: store.id,
        deviceName: store.name,
        stateDir: journal.directory,
        plugins: options.plugins,
        pluginConfigs: options.pluginConfigs,
        listRuntimeRoots: () => this.service.runtimeRoots(),
        maxStreams: this.maxStreams,
        log: this.logFn,
      });
      this.ownsNodePlugins = true;
    }
  }
  private modelCatalog?: ModelCatalogCache;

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
    return this.store.id;
  }
  get deviceName(): string {
    return this.store.name;
  }
  bindEvents(events: EventStoreInput, directory: SessionDirectory) {
    this.events = asEventStorage(events);
    this.directory = directory;
  }
  /**
   * Immediately replicate a single resolved session to the connected Hub:
   * - Serialized against in-flight `pump()` via `runSerializedSync` so an older
   *   `catalog` snapshot can never overtake `session.upsert` and clobber it.
   * - Incremental `session.upsert` RPC when the Hub advertises `sessionUpsert`.
   * - Immediate `pumpOnce()` fallback when connected to an older Hub.
   * - `{ synced: false, syncMode: 'offline' }` when disconnected.
   */
  async syncSession(
    session: Session,
  ): Promise<{ synced: boolean; syncMode: SessionResolveSyncMode }> {
    const rpc = this.rpc;
    if (this.closed || !this.ready || !rpc || this.socket?.readyState !== WebSocket.OPEN) {
      return { synced: false, syncMode: 'offline' };
    }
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
  onStatusChange(
    listener: (state: 'disconnected' | 'connecting' | 'connected' | 'revoked') => void,
  ): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }
  async callAgentTool(call: AgentToolCall): Promise<object> {
    const rpc = this.rpc;
    if (!this.ready || !rpc || this.socket?.readyState !== WebSocket.OPEN)
      throw new PierError('hub_unreachable', '汇总中心未连接。', 503);
    if (!this.agentTools)
      throw new PierError(
        'workspace_mcp_unavailable',
        '汇总中心版本暂不支持设备发起会话工具调用。',
        409,
      );
    if (
      !this.workspaceDiscovery &&
      (call.tool === 'workspace_devices' ||
        (call.tool === 'sessions_find' &&
          (call.args.deviceId || call.args.cursor || call.args.ifRevision)))
    )
      throw new PierError(
        'workspace_discovery_unavailable',
        '汇总中心版本暂不支持设备筛选、目录分页或版本查询。',
        409,
      );
    if (call.tool === 'workspace_session_create' && !this.workspaceSessionCreation)
      throw new PierError('create_unavailable', '汇总中心版本暂不支持跨设备新建会话。', 409);
    try {
      return await rpc.sendRequest<object>('agent.call', call);
    } catch (error) {
      return fromRpc(
        error,
        call.tool === 'session_send' ||
          call.tool === 'session_fork' ||
          call.tool === 'workspace_session_create',
      );
    }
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
    this.teardownActiveStreams(4001, 'device leaving hub');
    old?.close(1000, 'device leaving hub');
    this.started = false;
    this.setConnectionState('disconnected');
    await this.store.leave();
  }
  async start() {
    await this.ensureNodePlugins();
    const hub = await this.store.joined();
    if (!hub || this.started) return;
    if (!this.events || !this.directory)
      throw new Error('The node event store and session directory are required');
    this.started = true;
    this.cursor = await this.store.eventCursor(
      hub.id,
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
    const hub = await this.store.joined();
    if (!hub) return;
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
    const hub = await this.store.joined();
    if (!hub || this.closed) return;
    this.setConnectionState('connecting');
    const url = hubWsUrl(hub.origin, '/api/device-link');
    const agent = hub.pin ? pinnedAgent(hub.pin) : undefined;
    const socket = new WebSocket(url, {
      ...(agent && { agent }),
      headers: { Authorization: 'Bearer ' + hub.token, 'X-Pier-Device': this.store.id },
      maxPayload: maxDeviceFrame,
      handshakeTimeout: 10000,
    });
    this.socket = socket;
    // Node-side silence watchdog. The hub only pings outward; when a FIN is lost
    // (lid close / network switch) the TCP socket can stay OPEN forever. Any
    // inbound ping or frame refreshes liveness; silence past the threshold is a
    // half-open link and must be terminated so the backoff reconnect runs.
    let lastActivityAt = Date.now();
    const noteActivity = () => {
      lastActivityAt = Date.now();
    };
    socket.on('ping', noteActivity);
    socket.on('message', noteActivity);
    const watchdogIntervalMs = Math.min(
      5000,
      Math.max(MIN_NODE_ACTIVITY_TIMEOUT_MS, Math.floor(this.activityTimeoutMs / 2)),
    );
    const watchdog = setInterval(() => {
      if (this.closed || this.socket !== socket) {
        clearInterval(watchdog);
        return;
      }
      if (Date.now() - lastActivityAt < this.activityTimeoutMs) return;
      clearInterval(watchdog);
      this.logFn?.('warn', 'Device link silent past activity timeout; terminating to reconnect', {
        deviceId: this.store.id,
        timeoutMs: this.activityTimeoutMs,
      });
      try {
        socket.terminate();
      } catch {
        /* The socket is already gone; its close handler drives reconnect. */
      }
    }, watchdogIntervalMs);
    watchdog.unref();
    socket.on('unexpected-response', (_request, response) => {
      if (response.statusCode === 401) this.setConnectionState('revoked');
      response.resume();
      socket.terminate();
    });
    socket.on('error', () => {});
    socket.on('open', () => {
      if (this.closed) {
        socket.close();
        return;
      }
      this.attempts = 0;
      const rpc = connection(socket);
      this.rpc = rpc;
      this.handlers(rpc, hub.id);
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
      hub = await this.store.joined(),
      events = this.events,
      directory = this.directory;
    if (
      !rpc ||
      !socket ||
      !hub ||
      !events ||
      !directory ||
      !this.ready ||
      this.pumping ||
      this.closed
    )
      return;
    this.pumping = true;
    let revision = this.catalogRevision;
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
          ...normalizeListForWire(catalog.list),
          eventBaseline: { epoch: events.epoch, cursor: reset },
        });
        if (this.rpc !== rpc) return;
        this.catalogRevision = catalog.revision;
        this.cursor = reset;
        await this.store.saveEventCursor(hub.id, events.epoch, this.cursor);
      } else {
        const rows = (await canonicalEventRows(this.service, page)).filter(
          (row) =>
            row.event.source !== 'plugin' && localSessionId.safeParse(row.event.sessionId).success,
        );
        const catalog = await events.catalogAfter(this.catalogRevision);
        if (catalog) {
          const latest = directory.scoped(catalog);
          revision = latest.revision;
          await rpc.sendRequest('catalog', normalizeListForWire(latest.list));
          if (this.rpc !== rpc) return;
          this.catalogRevision = latest.revision;
        }
        if (rows.length)
          await rpc.sendRequest('events', {
            epoch: events.epoch,
            rows: normalizeRowsForWire(rows),
          });
        if (this.rpc !== rpc) return;
        if (page.length) {
          this.cursor = page.at(-1)!.event.cursor;
          await this.store.saveEventCursor(hub.id, events.epoch, this.cursor);
        }
      }
    } catch (error) {
      if (this.rpc !== rpc) return;
      const failure = rpcFailure(error);
      if (failure?.code === 'payload_too_large') {
        // Reconnecting cannot shrink an oversized publication. Keep the last
        // acknowledged cursor and wait for a new source revision.
        this.blockedRevision = revision;
        channel('ai-pier.device.sync').publish({
          deviceId: this.store.id,
          revision,
          cursor: this.cursor,
          code: failure.code,
        });
        return;
      }
      // A dropped link leaves the last acknowledged cursor unchanged; reconnect starts from it.
      socket.terminate();
    } finally {
      this.pumping = false;
      this.scheduleEvents();
    }
  }
  private handlers(rpc: ReturnType<typeof connection>, hubId: string) {
    let handshakeNotice: DeviceMaintenance | undefined;
    let sendPermissionPolicy = false;
    this.sessionUpsertSupported = false;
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
      const ready = z
        .object({
          hubId: z.string().uuid(),
          agentTools: z.boolean().optional(),
          workspaceDiscovery: z.boolean().optional(),
          workspaceSessionCreation: z.boolean().optional(),
          maintenance: z.boolean().optional(),
          deviceStreams: z.boolean().optional(),
        })
        .safeParse(value);
      if (!ready.success || ready.data.hubId !== hubId) {
        this.socket?.close(1008, 'hub identity mismatch');
        return;
      }
      if (this.rpc === rpc) {
        this.maintenanceSupported = ready.data.maintenance === true;
        this.ready = true;
        this.blockedRevision = undefined;
        this.agentTools = ready.data.agentTools === true;
        this.workspaceDiscovery = ready.data.workspaceDiscovery === true;
        this.workspaceSessionCreation = ready.data.workspaceSessionCreation === true;
        this.deviceStreams = ready.data.deviceStreams === true;
        this.setConnectionState('connected');
        this.scheduleEvents(0);
        // The initial catalog may take longer than the verification window.
        // Reconcile a transition that happened between identity and ready.
        if (this.maintenanceSupported) {
          const publish = async () => {
            const current = localNotice(this.journal.directory, true);
            if (current?.at !== handshakeNotice?.at || current?.state !== handshakeNotice?.state)
              await this.announceMaintenance(current);
          };
          void publish().catch((error) =>
            channel('ai-pier.device.maintenance').publish({
              deviceId: this.store.id,
              error: error instanceof Error ? error.name : 'unknown',
            }),
          );
        }
      }
    });
    const serve = deviceRequestHandler(rpc);
    serve('identity', z.object({}).strict(), async () => {
      await this.ensureNodePlugins();
      const notice = localNotice(this.journal.directory, true);
      handshakeNotice = notice;
      return deviceNodeIdentity(
        this.store.id,
        hubId,
        this.service,
        this.nodePlugins?.descriptors() ?? [],
        !!this.modelCatalog,
        notice,
        Boolean(this.autoUpdateScheduler),
      );
    });

    registerDeviceAutoUpdateHandlers(serve, {
      getScheduler: () => this.autoUpdateScheduler,
      getWorkspaceRestart: () => this.workspaceRestart,
      logError: (error) =>
        this.logFn?.('error', 'pier.auto_update.rpc_apply_trigger_failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
    });

    registerDevicePluginHandlers(serve, {
      store: this.store,
      maxStreams: this.maxStreams,
      activeStreams: this.activeStreams,
      logFn: this.logFn,
      isReady: () => !this.closed && this.ready,
      getPlugins: async () => {
        await this.ensureNodePlugins();
        return this.nodePlugins;
      },
    });
    const node = this;
    if (this.quota) registerDeviceQuotaHandler(serve, this.quota);
    registerDeviceSessionHandlers(serve, {
      get sendPermissionPolicy() {
        return sendPermissionPolicy;
      },
      service: this.service,
      journal: this.journal,
      providers: this.providers,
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
      return normalizeListForWire(catalog.list);
    });
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.eventTimer);
    this.teardownActiveStreams(1001, 'node stopping');
    this.socket?.close(1001, 'node stopping');
    this.rpc?.dispose();
    if (this.ownsNodePlugins) {
      await this.nodePlugins?.close();
    }
  }
}
