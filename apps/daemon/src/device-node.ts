import WebSocket from 'ws';
import type { MessageConnection } from 'vscode-jsonrpc/node';
import {
  agentIdPattern,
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
import { z } from 'zod';
import type { SendJournal } from './journal.ts';
import type { ProviderStore } from './provider-store.ts';
import { validateReplyImages } from './reply-images.ts';
import { DevicesStore } from './devices-store.ts';
import type { EventStore } from './event-store.ts';
import type { SessionDirectory } from './session-directory.ts';
import { pinnedAgent } from './device-tls.ts';
import type { AgentToolCall } from './agent-tools.ts';
import { collaborativeCreationSchema, createNativeSession } from './create-session.ts';
import { answerNativeQuestion, parseQuestionSubmission } from './questions.ts';
import {
  connection,
  fromRpc,
  hubOrigin,
  historyCursor,
  historyTurns,
  imagesSchema,
  localSessionId,
  maxDeviceFrame,
  requestId,
  rpcError,
  settingsSchema,
  toolBodies,
  toolBodyRef,
} from './device-wire.ts';

/** A node connects outward; all source operations still run in its own local service and journal. */
export class DeviceNode {
  private readonly store: DevicesStore;
  private readonly service: PierService;
  private readonly journal: SendJournal;
  private readonly providers?: ProviderStore;
  private socket?: WebSocket;
  private rpc?: MessageConnection;
  private timer?: NodeJS.Timeout;
  private events?: EventStore;
  private directory?: SessionDirectory;
  private eventTimer?: NodeJS.Timeout;
  private cursor = 0;
  private catalogRevision = 0;
  private ready = false;
  private agentTools = false;
  private workspaceDiscovery = false;
  private workspaceSessionCreation = false;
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
    store: DevicesStore,
    service: PierService,
    journal: SendJournal,
    providers?: ProviderStore,
  ) {
    this.store = store;
    this.service = service;
    this.journal = journal;
    this.providers = providers;
  }
  bindEvents(events: EventStore, directory: SessionDirectory) {
    this.events = events;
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
  leaveRevoked(force = false) {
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
    old?.close(1000, 'device leaving hub');
    this.store.leave();
    this.started = false;
    this.setConnectionState('disconnected');
  }
  async start() {
    const hub = this.store.joined();
    if (!hub || this.started) return;
    if (!this.events || !this.directory)
      throw new Error('The node event store and session directory are required');
    this.started = true;
    this.cursor = this.store.eventCursor(hub.id, this.events.epoch, this.events.bounds().last);
    this.connect();
  }
  /** Re-establish connection using updated credentials (e.g. after direct re-enrollment). */
  async reconnect() {
    if (this.closed) return;
    if (!this.started) {
      await this.start();
      return;
    }
    const hub = this.store.joined();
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
    old?.terminate();
    this.attempts = 0;
    this.connect();
  }
  private connect() {
    if (this.closed) return;
    const hub = this.store.joined();
    if (!hub) return;
    this.setConnectionState('connecting');
    const url = new URL(hubOrigin(hub.origin));
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = '/api/device-link';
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
      clearTimeout(this.eventTimer);
      this.eventTimer = undefined;
      this.socket = undefined;
      if (!this.closed && this.connectionState !== 'revoked') {
        this.setConnectionState('disconnected');
        const wait = Math.min(30000, 500 * 2 ** Math.min(this.attempts++, 6));
        this.timer = setTimeout(() => this.connect(), wait);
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
      hub = this.store.joined(),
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
    try {
      const { head, reset, rows: page } = events.replay(this.cursor);
      if (this.cursor > head) throw new Error('Device event history moved backwards');
      if (reset !== undefined) {
        const catalog = await directory.local();
        await rpc.sendRequest('catalog', {
          ...catalog.list,
          eventBaseline: { epoch: events.epoch, cursor: reset },
        });
        if (this.rpc !== rpc) return;
        this.catalogRevision = catalog.revision;
        this.cursor = reset;
        this.store.saveEventCursor(hub.id, events.epoch, this.cursor);
      } else {
        const rows = page.filter(
          (row) =>
            row.event.source !== 'plugin' && localSessionId.safeParse(row.event.sessionId).success,
        );
        const catalog = events.catalogAfter(this.catalogRevision);
        if (catalog) {
          const latest = directory.scoped(catalog);
          await rpc.sendRequest('catalog', latest.list);
          if (this.rpc !== rpc) return;
          this.catalogRevision = latest.revision;
        }
        if (rows.length) await rpc.sendRequest('events', { epoch: events.epoch, rows });
        if (this.rpc !== rpc) return;
        if (page.length) {
          this.cursor = page.at(-1)!.event.cursor;
          this.store.saveEventCursor(hub.id, events.epoch, this.cursor);
        }
      }
    } catch {
      // A dropped link leaves the last acknowledged cursor unchanged; reconnect starts from it.
      socket.terminate();
    } finally {
      this.pumping = false;
      this.scheduleEvents();
    }
  }
  private handlers(rpc: MessageConnection, hubId: string) {
    rpc.onNotification('ready', (value: unknown) => {
      const ready = z
        .object({
          hubId: z.string().uuid(),
          agentTools: z.boolean().optional(),
          workspaceDiscovery: z.boolean().optional(),
          workspaceSessionCreation: z.boolean().optional(),
        })
        .safeParse(value);
      if (!ready.success || ready.data.hubId !== hubId) {
        this.socket?.close(1008, 'hub identity mismatch');
        return;
      }
      if (this.rpc === rpc) {
        this.ready = true;
        this.agentTools = ready.data.agentTools === true;
        this.workspaceDiscovery = ready.data.workspaceDiscovery === true;
        this.workspaceSessionCreation = ready.data.workspaceSessionCreation === true;
        this.setConnectionState('connected');
        this.scheduleEvents(0);
      }
    });
    const serve = (name: string, schema: z.ZodType, handler: (args: any) => Promise<unknown>) => {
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
    serve('identity', z.object({}).strict(), async () => ({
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
    }));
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
          const remembered = this.journal.sessionPermissionMode(p.id);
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
      return this.events.readLive(p.id);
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
        const prepared = await this.service.prepareFork(p.id, {
          text: p.text,
          images: p.images,
          settings: p.settings,
          pierMcp: p.pierMcp,
          requestId: p.requestId,
        });
        const fingerprints = p.images?.length ? await validateReplyImages(p.images) : undefined;
        return this.journal.dispatch(
          prepared.session,
          p.text ?? '',
          p.requestId,
          () =>
            prepared.deliver((forkedId, update) => {
              this.events?.stream(
                { id: forkedId, cwd: prepared.cwd, agent: prepared.agent },
                p.requestId,
                update,
              );
            }),
          {
            cwd: prepared.cwd,
            kind: 'fork',
            images: fingerprints,
            settings: p.settings,
            creation: true,
            sourceSession: p.id,
            pierMcp: p.pierMcp,
          },
        );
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
        const rememberedPermission =
          p.delivery || p.settings?.permissionMode
            ? undefined
            : this.journal.sessionPermissionMode(p.id);
        const effectiveSettings = rememberedPermission
          ? { ...p.settings, permissionMode: rememberedPermission }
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
            prepared.deliver((update) =>
              events.stream(
                { id: p.id, cwd: prepared.cwd, agent: prepared.agent },
                p.requestId,
                update,
              ),
            ),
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
    this.socket?.close(1001, 'node stopping');
    this.rpc?.dispose();
  }
}
