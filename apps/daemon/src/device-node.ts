import { localNotice } from './upgrade-state.ts';
import { type DeviceMaintenance } from '@ai-pier/core';
import { channel } from 'node:diagnostics_channel';
import WebSocket from 'ws';
import type { MessageConnection } from 'vscode-jsonrpc/node';
import {
  agentIdPattern,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  pierMcpAccessModes,
  PierError,
  nativeProviderId,
  providerIdPattern,
  providerWireApis,
  type ReplyImage,
  type ReplySettings,
  type TurnDelivery,
} from '@ai-pier/core';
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
import { validateReplyImages } from './reply-images.ts';
import type { SessionDirectory } from './session-directory.ts';
import { pinnedAgent } from './device-tls.ts';
import type { AgentToolCall } from './agent-tools.ts';
import { collaborativeCreationSchema, createNativeSession } from './create-session.ts';
import { answerNativeQuestion, parseQuestionSubmission } from './questions.ts';
import {
  DEFAULT_MAX_STREAMS_PER_DEVICE,
  normalizeIdleTimeoutMs,
  normalizeMaxBufferedBytes,
  validateStreamParams,
  WebSocketDeviceStream,
} from './device-stream.ts';
import { NodePluginRuntime } from './node-plugin-runtime.ts';
import {
  connection,
  deviceCapabilitiesSchema,
  fromRpc,
  hubWsUrl,
  historyCursor,
  historyTurns,
  imagesSchema,
  localSessionId,
  maxDeviceFrame,
  pluginCallSchema,
  pluginOpenStreamSchema,
  requestId,
  rpcError,
  rpcFailure,
  settingsSchema,
  toolBodies,
  toolBodyRef,
} from './device-wire.ts';

export interface DeviceNodeOptions {
  plugins?: readonly PierPlugin[];
  pluginConfigs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  maxStreams?: number;
  log?: (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ) => void;
}

/** A node connects outward; all source operations still run in its own local service and journal. */
export class DeviceNode {
  private readonly store: DevicesStorage;
  private readonly service: PierService;
  private readonly journal: JournalStorage;
  private readonly providers?: ProviderStore;
  private readonly maxStreams: number;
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
  private agentTools = false;
  private workspaceDiscovery = false;
  private workspaceSessionCreation = false;
  private deviceStreams = false;
  private pumping = false;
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
    this.store = asDevicesStorage(store);
    this.service = service;
    this.journal = asJournalStorage(journal);
    this.providers = providers;
    this.maxStreams = options?.maxStreams ?? DEFAULT_MAX_STREAMS_PER_DEVICE * 2;
    this.logFn = options?.log;
    if (options?.plugins?.length) {
      this.nodePlugins = new NodePluginRuntime({
        deviceId: store.id,
        deviceName: store.name,
        stateDir: journal.directory,
        plugins: options.plugins,
        pluginConfigs: options.pluginConfigs,
        maxStreams: this.maxStreams,
        log: this.logFn,
      });
      this.ownsNodePlugins = true;
    }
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
  bindEvents(events: EventStoreInput, directory: SessionDirectory) {
    this.events = asEventStorage(events);
    this.directory = directory;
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
      agent?.destroy();
      if (this.socket !== socket) return;
      this.rpc?.dispose();
      this.rpc = undefined;
      this.ready = false;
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
    if (this.closed || !this.ready || this.eventTimer || this.pumping) return;
    this.eventTimer = setTimeout(() => {
      this.eventTimer = undefined;
      void this.pump();
    }, ms);
    this.eventTimer.unref();
  }
  private async pump() {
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
          ...catalog.list,
          eventBaseline: { epoch: events.epoch, cursor: reset },
        });
        if (this.rpc !== rpc) return;
        this.catalogRevision = catalog.revision;
        this.cursor = reset;
        await this.store.saveEventCursor(hub.id, events.epoch, this.cursor);
      } else {
        const rows = page.filter(
          (row) =>
            row.event.source !== 'plugin' && localSessionId.safeParse(row.event.sessionId).success,
        );
        const catalog = await events.catalogAfter(this.catalogRevision);
        if (catalog) {
          const latest = directory.scoped(catalog);
          revision = latest.revision;
          await rpc.sendRequest('catalog', latest.list);
          if (this.rpc !== rpc) return;
          this.catalogRevision = latest.revision;
        }
        if (rows.length) await rpc.sendRequest('events', { epoch: events.epoch, rows });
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
    rpc.onNotification('capabilities', (input: unknown) => {
      const capabilities = deviceCapabilitiesSchema.safeParse(input);
      if (capabilities.success && capabilities.data.chunkedRpc === true) rpc.enableChunkedRpc();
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
    const serve = <T>(
      name: string,
      schema: z.ZodType<T>,
      handler: (args: T) => Promise<unknown>,
    ) => {
      rpc.onRequest(name, async (input: unknown) => {
        const parsed = schema.safeParse(input);
        if (!parsed.success)
          throw rpcError(new PierError('invalid_request', '设备请求格式无效。', 400));
        try {
          return await handler(parsed.data);
        } catch (error) {
          throw rpcError(error);
        }
      });
    };
    const session = z.object({ id: localSessionId }).strict();
    serve('identity', z.object({}).strict(), async () => {
      await this.ensureNodePlugins();
      const notice = localNotice(this.journal.directory, true);
      handshakeNotice = notice;
      return {
        ...(notice && { maintenance: notice }),
        deviceId: this.store.id,
        hubId,
        version: 1,
        platform: `${process.platform}/${process.arch}`,
        nodeVersion: process.version,
        historyWindows: true,
        lazyToolBodies: true,
        creationControls: true,
        artifacts: true,
        creationSources: this.service
          .pierCreationSources()
          .map(({ agent, source }) => ({ agent, source })),
        runtimeLabels: Object.fromEntries(
          this.service.runtimeSources().map(({ id, label }) => [id, label]),
        ),
        runtimeWireApis: Object.fromEntries(
          this.service
            .runtimeSources()
            .filter((rt) => rt.supportedWireApis?.length)
            .map(({ id, supportedWireApis }) => [id, [...supportedWireApis!]]),
        ),
        plugins: this.nodePlugins?.descriptors() ?? [],
        capabilities: {
          chunkedRpc: true,
          pluginCall: true,
          deviceStream: true,
        },
      };
    });
    serve('plugin.call', pluginCallSchema, async (p) => {
      await this.ensureNodePlugins();
      if (!this.nodePlugins) {
        throw new PierError(
          'plugin_unavailable_on_device',
          `目标设备未安装或未启用插件 ${p.pluginId}。`,
          501,
        );
      }
      return this.nodePlugins.callMethod({
        pluginId: p.pluginId,
        callerPluginId: p.callerPluginId,
        method: p.method,
        params: p.params,
      });
    });
    serve('plugin.openStream', pluginOpenStreamSchema, async (p) => {
      await this.ensureNodePlugins();
      if (!this.nodePlugins) {
        throw new PierError(
          'plugin_unavailable_on_device',
          `目标设备未安装或未启用插件 ${p.pluginId}。`,
          501,
        );
      }
      const handler = this.nodePlugins.resolveStreamHandler(
        p.pluginId,
        p.callerPluginId,
        p.streamType,
      );
      if (this.activeStreams.size >= this.maxStreams) {
        throw new PierError('device_stream_limit', '该设备并发数据流隧道数已达上限。', 429);
      }
      const hub = await this.store.joined();
      if (!hub || this.closed || !this.ready) {
        throw new PierError('device_offline', '设备未连接到汇总中心。', 503);
      }
      const validatedParams = validateStreamParams(p.params);
      const maxBufferedBytes = normalizeMaxBufferedBytes(p.maxBufferedBytes);
      const idleTimeoutMs = normalizeIdleTimeoutMs(p.idleTimeoutMs);
      const url = hubWsUrl(hub.origin, '/api/device-stream');
      const agent = hub.pin ? pinnedAgent(hub.pin) : undefined;
      const streamSocket = new WebSocket(url, {
        ...(agent && { agent }),
        headers: {
          Authorization: 'Bearer ' + hub.token,
          'X-Pier-Device': this.store.id,
          'X-Pier-Stream-Ticket': p.ticket,
        },
        maxPayload: maxDeviceFrame,
        handshakeTimeout: 10_000,
      });

      const abortController = new AbortController();
      let streamRef: WebSocketDeviceStream | undefined;
      const stream = await new Promise<WebSocketDeviceStream>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error, opened?: WebSocketDeviceStream) => {
          if (settled) return;
          settled = true;
          streamSocket.off('open', onOpen);
          streamSocket.off('unexpected-response', onUnexpected);
          streamSocket.off('error', onError);
          streamSocket.off('close', onClose);
          if (err || !opened) {
            agent?.destroy();
            try {
              streamSocket.terminate();
            } catch {
              /* ignore */
            }
            reject(err ?? new PierError('stream_connect_failed', '数据流连接失败。', 502));
          } else {
            resolve(opened);
          }
        };
        const onOpen = () => {
          // Attach WebSocketDeviceStream synchronously during 'open' so any WebSocket frames
          // coalesced with the HTTP 101 response (common behind reverse proxies) are buffered
          // instead of dropped before listeners bind on the next microtask.
          const opened = new WebSocketDeviceStream({
            streamId: p.streamId,
            deviceId: this.store.id,
            pluginId: p.pluginId,
            streamType: p.streamType,
            socket: streamSocket,
            maxBufferedBytes,
            idleTimeoutMs,
            onCleanup: () => {
              if (streamRef) this.activeStreams.delete(streamRef);
              agent?.destroy();
              abortController.abort();
            },
          });
          streamRef = opened;
          finish(undefined, opened);
        };
        const onUnexpected = (_req: unknown, res: { statusCode?: number; resume(): void }) => {
          const status = res.statusCode ?? 502;
          res.resume();
          finish(
            new PierError(
              status === 401 || status === 403 ? 'invalid_stream_ticket' : 'stream_connect_failed',
              `汇总中心拒绝数据流连接（HTTP ${status}）。`,
              status >= 400 && status <= 599 ? status : 502,
            ),
          );
        };
        const onError = (err: Error) => {
          finish(new PierError('stream_connect_failed', err.message || '数据流连接失败。', 502));
        };
        const onClose = () => {
          finish(new PierError('stream_connect_failed', '数据流连接在建立前关闭。', 502));
        };
        streamSocket.once('open', onOpen);
        streamSocket.once('unexpected-response', onUnexpected);
        streamSocket.once('error', onError);
        streamSocket.once('close', onClose);
      });

      if (this.closed || !this.ready) {
        stream.terminate(4001, 'device link closed');
        throw new PierError('device_offline', '设备控制链路已中断。', 503);
      }

      this.activeStreams.add(stream);
      try {
        const pending = handler(stream, {
          pluginId: p.pluginId,
          streamType: p.streamType,
          callerPluginId: p.callerPluginId,
          deviceId: this.store.id,
          params: validatedParams,
          signal: abortController.signal,
        });
        if (pending && typeof (pending as Promise<void>).catch === 'function') {
          void (pending as Promise<void>).catch((err) => {
            this.logFn?.('warn', 'pier.device_node.stream_handler_failed', {
              plugin: p.pluginId,
              streamType: p.streamType,
              error: err instanceof Error ? err.message : String(err),
            });
            stream.close(1011, 'stream handler failed');
          });
        }
      } catch (err) {
        stream.close(1011, 'stream handler failed');
        throw err;
      }
      return { ok: true, streamId: p.streamId };
    });
    serve(
      'create',
      collaborativeCreationSchema.extend({ session: localSessionId }),
      async (input) => {
        const { session: expectedSession, ...creation } = input;
        if (!this.events) throw new Error('The node event store is required');
        return createNativeSession(
          this.service,
          this.journal,
          this.events,
          creation,
          expectedSession,
          this.providers,
        );
      },
    );
    serve('list', z.object({}).strict(), async () => {
      if (!this.directory) throw new Error('The node session directory is required');
      const catalog = await this.directory.local();
      if (this.rpc === rpc && !this.ready) this.catalogRevision = catalog.revision;
      return catalog.list;
    });
    serve(
      'read',
      session.extend({ recentTurns: historyTurns.optional(), toolBodies: toolBodies.optional() }),
      async (p) => {
        if (!this.events) throw new Error('The node event store is required');
        const options = { recentTurns: p.recentTurns, toolBodies: p.toolBodies };
        const detail = await this.events.read(p.id, () => this.service.read(p.id, options));
        if (!detail.replySelection?.permissionMode) {
          const remembered = await this.journal.sessionPermissionMode(p.id);
          if (remembered) {
            return {
              ...detail,
              replySelection: { ...detail.replySelection, permissionMode: remembered },
            };
          }
        }
        return detail;
      },
    );
    serve(
      'history',
      session.extend({
        turns: historyTurns,
        before: historyCursor,
        toolBodies: toolBodies.optional(),
      }),
      (p) =>
        this.service.readHistory(p.id, {
          before: p.before,
          turns: p.turns,
          toolBodies: p.toolBodies,
        }),
    );
    serve('toolBody', session.extend({ ref: toolBodyRef }), (p) =>
      this.service.readToolBody(p.id, p.ref),
    );
    serve('live', session, async (p) => {
      if (!this.events) throw new Error('The node event store is required');
      await this.service.authorize(p.id);
      return await this.events.readLive(p.id);
    });
    serve('models', session, async (p) => this.service.replyModels(p.id));
    serve('permissions', session, async (p) => this.service.sessionPermissionModes(p.id));
    serve(
      'createModels',
      z
        .object({
          agent: z.string().regex(agentIdPattern),
          cwd: z.string().min(1).max(4096),
          provider: z.string().regex(providerIdPattern).optional(),
        })
        .strict(),
      async (p) => {
        if (p.provider && p.provider !== nativeProviderId) {
          if (!this.providers) {
            throw new PierError('provider_unavailable', '此节点未启用模型通道管理。', 409);
          }
          return this.providers.replyModels(p.provider);
        }
        return this.service.createModels(p.agent, p.cwd);
      },
    );
    serve(
      'permissionModes',
      z.object({ agent: z.string().regex(agentIdPattern) }).strict(),
      async (p) => this.service.permissionModes(p.agent),
    );
    serve(
      'providers',
      z.object({ wireApi: z.enum(providerWireApis).optional() }).strict(),
      async (p) =>
        this.providers
          ? this.providers.list(p.wireApi ? { wireApis: [p.wireApi] } : undefined)
          : [
              {
                id: nativeProviderId,
                label: '原生（默认）',
                mode: 'native' as const,
                hasCredentials: true,
              },
            ],
    );
    serve('providerDefaults', z.object({}).strict(), async () =>
      this.providers ? this.providers.getDefaults() : {},
    );
    serve(
      'setProviderDefault',
      z
        .object({
          wireApi: z.enum(providerWireApis),
          providerId: z.string().regex(providerIdPattern).nullable(),
        })
        .strict(),
      async (p) => {
        if (!this.providers) {
          throw new PierError('provider_unavailable', '此节点未启用模型通道管理。', 409);
        }
        return this.providers.setDefaultForWireApi(p.wireApi, p.providerId);
      },
    );
    serve(
      'providerModels',
      z
        .object({
          providerId: z.string().regex(providerIdPattern),
          refresh: z.boolean().optional(),
        })
        .strict(),
      async (p) => {
        if (!this.providers) {
          throw new PierError('provider_unavailable', '此节点未启用模型通道管理。', 409);
        }
        return this.providers.replyModels(p.providerId, { refresh: p.refresh === true });
      },
    );
    serve(
      'fork',
      session.extend({
        text: z.string().max(64000).optional(),
        requestId,
        images: imagesSchema,
        settings: settingsSchema.optional(),
        pierMcp: z.enum(pierMcpAccessModes).optional(),
      }),
      async (p) => {
        const parentLock = await this.journal.sessionPermissionLock(p.id);
        let effectiveSettings = p.settings;
        if (parentLock) {
          if (
            p.settings?.permissionMode &&
            !isPermissionModeWithinCeiling(p.settings.permissionMode, parentLock.maxPermissionMode)
          ) {
            throw new PierError(
              'permission_locked',
              '源会话已锁定权限上限，Fork 不得突破该上限。',
              403,
            );
          }
          if (!p.settings?.permissionMode) {
            effectiveSettings = { ...p.settings, permissionMode: parentLock.maxPermissionMode };
          }
        }
        const prepared = await this.service.prepareFork(p.id, {
          text: p.text,
          images: p.images,
          settings: effectiveSettings,
          pierMcp: p.pierMcp,
          requestId: p.requestId,
        });
        const fingerprints = p.images?.length ? await validateReplyImages(p.images) : undefined;
        const receipt = await this.journal.dispatch(
          prepared.session,
          p.text ?? '',
          p.requestId,
          () =>
            prepared.deliver((forkedId, update) => {
              void this.events?.stream(
                { id: forkedId, cwd: prepared.cwd, agent: prepared.agent },
                p.requestId,
                update,
              );
            }),
          {
            cwd: prepared.cwd,
            kind: 'fork',
            images: fingerprints,
            settings: effectiveSettings,
            creation: true,
            sourceSession: p.id,
            pierMcp: p.pierMcp,
          },
        );
        if (parentLock && receipt.sessionId) {
          await this.journal.lockSessionPermissionMode(
            receipt.sessionId,
            parentLock.maxPermissionMode,
          );
        }
        return receipt;
      },
    );
    serve('html', session.extend({ key: z.string().regex(/^[a-f0-9]{64}$/) }), async (p) => ({
      html: await this.service.readHtml(p.id, p.key),
    }));
    serve('image', session.extend({ key: z.string().regex(/^[a-f0-9]{64}$/) }), async (p) => ({
      data: Buffer.from(await this.service.readImage(p.id, p.key)).toString('base64'),
    }));
    serve('readArtifact', session.extend({ path: z.string().min(1).max(4096) }), async (p) =>
      this.service.readArtifact(p.id, p.path),
    );
    serve(
      'send',
      session.extend({
        delivery: z
          .strictObject({
            mode: z.enum(['steer', 'queue']),
            turnId: z.string().min(1).max(256),
          })
          .optional(),
        text: z.string().max(64000),
        requestId,
        images: imagesSchema,
        settings: settingsSchema.optional(),
      }),
      async (p: {
        id: string;
        text: string;
        requestId: string;
        images?: ReplyImage[];
        settings?: ReplySettings;
        delivery?: TurnDelivery;
      }) => {
        if (!p.text.trim() && !p.images?.length)
          throw new PierError('invalid_request', '请填写消息或添加图片。', 400);
        const lock = await this.journal.sessionPermissionLock(p.id);
        if (
          lock &&
          p.settings?.permissionMode &&
          !isPermissionModeWithinCeiling(p.settings.permissionMode, lock.maxPermissionMode)
        ) {
          throw new PierError(
            'permission_locked',
            '该会话已锁定权限上限，禁止超出锁定权限模式。',
            403,
          );
        }
        const rememberedPermission =
          p.delivery || p.settings?.permissionMode
            ? undefined
            : await this.journal.sessionPermissionMode(p.id);
        const effectivePermission =
          p.settings?.permissionMode ??
          (lock
            ? rememberedPermission &&
              isPermissionModeWithinCeiling(rememberedPermission, lock.maxPermissionMode)
              ? rememberedPermission
              : lock.maxPermissionMode
            : rememberedPermission);
        const effectiveSettings =
          !p.delivery && effectivePermission
            ? { ...p.settings, permissionMode: effectivePermission }
            : p.settings;
        const prepared = await this.service.prepareSend(
          p.id,
          p.text,
          p.images,
          effectiveSettings,
          p.requestId,
          p.delivery,
        );
        const images = p.images?.length ? await validateReplyImages(p.images) : undefined;
        if (!this.events) throw new Error('The node event store is required');
        const events = this.events;
        return this.journal.dispatch(
          p.id,
          p.text,
          p.requestId,
          () =>
            prepared.deliver((update) => {
              void events.stream(
                { id: p.id, cwd: prepared.cwd, agent: prepared.agent },
                p.requestId,
                update,
              );
            }),
          {
            cwd: prepared.cwd,
            kind: 'message',
            images,
            settings: effectiveSettings,
            delivery: p.delivery,
          },
        );
      },
    );
    serve(
      'interrupt',
      session.extend({ turnId: z.string().min(1).max(256), requestId }),
      async (p) => {
        const prepared = await this.service.prepareInterrupt(p.id, p.turnId);
        return this.journal.dispatch(p.id, p.turnId, p.requestId, prepared.deliver, {
          cwd: prepared.cwd,
          kind: 'interrupt',
        });
      },
    );
    serve('question', z.looseObject({ id: localSessionId }), async ({ id, ...body }) => {
      const { requestId, ...response } = parseQuestionSubmission(body);
      return answerNativeQuestion(this.service, this.journal, id, requestId, response);
    });
    serve('inspect', session, async (p) => this.service.inspectApprovals(p.id));
    serve(
      'decision',
      session.extend({
        key: z.string().min(1).max(4096),
        decision: z.enum(['accept', 'decline']),
        requestId,
      }),
      async (p) => {
        const lock = await this.journal.sessionPermissionLock(p.id);
        if (lock && isReadOnlyPermissionMode(lock.maxPermissionMode) && p.decision === 'accept') {
          throw new PierError(
            'permission_locked',
            '该会话已锁定为只读权限上限，禁止批准提权或写入操作。',
            403,
          );
        }
        const prepared = await this.service.prepareDecision(p.id, p.key, p.decision);
        return this.journal.dispatch(
          p.id,
          JSON.stringify([p.key, p.decision]),
          p.requestId,
          prepared.deliver,
          { cwd: prepared.cwd, kind: 'approval' },
        );
      },
    );
    serve('operation', z.object({ requestId }).strict(), async (p) =>
      this.journal.operation(p.requestId, (id, cwd) => this.service.authorizeRecord(id, cwd)),
    );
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
