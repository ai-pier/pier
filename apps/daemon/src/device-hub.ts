import type { WebSocket } from 'ws';
import { channel } from 'node:diagnostics_channel';
import type { MessageConnection } from 'vscode-jsonrpc/node';
import {
  agentIdPattern,
  PierError,
  providerWireApis,
  type ProviderWireApi,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import { z } from 'zod';
import { DevicesStore } from './devices-store.ts';
import {
  catalogUpdateSchema,
  connection,
  pierCreationSource,
  eventBatchSchema,
  fromRpc,
  listSchema,
  localSessionId,
  rpcError,
} from './device-wire.ts';
import type { DeviceCatalogSync, EventStore } from './event-store.ts';
import { parseAgentToolCall, type AgentToolCall } from './agent-tools.ts';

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
  artifacts?: boolean;
  creationSources?: z.infer<typeof pierCreationSource>[];
  runtimeWireApis?: Record<string, ProviderWireApi[]>;
}
export class DeviceHub {
  private readonly links = new Map<string, Link>();
  readonly store: DevicesStore;
  readonly publicPin?: string;
  private events?: EventStore;
  constructor(store: DevicesStore, publicPin?: string) {
    this.store = store;
    this.publicPin = publicPin;
  }
  bindEvents(events: EventStore) {
    this.events = events;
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
  runtimeWireApis(id: string) {
    return this.links.get(id)?.runtimeWireApis;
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
        const sessions = this.store.get(id)?.sessions ?? [];
        this.events?.deviceCatalog(id, sessions, sessions, { force: true });
      }
    });
    rpc.onRequest('catalog', async (params: unknown) => {
      const p = catalogUpdateSchema.safeParse(params);
      if (
        !p.success ||
        !link.ready ||
        this.links.get(id) !== link ||
        !this.events ||
        !this.store.get(id)
      ) {
        throw rpcError(new PierError('invalid_catalog', '设备目录无效。', 400));
      }
      this.saveCatalog(id, p.data.sessions as Session[], p.data.issues, {
        baseline: p.data.eventBaseline,
      });
      return { ok: true };
    });
    rpc.onRequest('events', async (params: unknown) => {
      const parsed = eventBatchSchema.safeParse(params);
      if (!parsed.success || !link.ready || !this.events)
        throw rpcError(new PierError('invalid_event', '设备事件无效。', 400));
      const rows = parsed.data.rows;
      if (rows.some((row, i) => i > 0 && row.event.cursor <= rows[i - 1].event.cursor))
        throw rpcError(new PierError('invalid_event', '设备事件顺序无效。', 400));
      const known = new Set((this.store.get(id)?.sessions ?? []).map((s) => s.id));
      if (
        rows.some((row) => !known.has(row.event.sessionId) && row.event.type !== 'session.removed')
      ) {
        const latest = listSchema.parse(await rpc.sendRequest('list', {}));
        if (this.links.get(id) !== link || !this.store.get(id))
          throw rpcError(new PierError('device_offline', '设备已断开。', 503));
        this.saveCatalog(id, latest.sessions as Session[], latest.issues);
      }
      const cursor = this.events.appendDeviceEvents(id, parsed.data.epoch, rows);
      return { cursor };
    });
    if (executeAgentTool) {
      rpc.onRequest('agent.call', async (input: unknown) => {
        try {
          const device = this.store.get(id);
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
        })
        .parse(await rpc.sendRequest('identity', {}));
      if (hello.deviceId !== id || hello.hubId !== this.store.id)
        throw new Error('identity mismatch');
      if (hello.platform || hello.nodeVersion) {
        this.store.updateMetadata(id, {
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
      link.creationSources = hello.creationSources?.map((source) => {
        const label = hello.runtimeLabels?.[source.agent];
        return { ...source, ...(label && { label }) };
      });
      link.ready = true;
      this.saveCatalog(id, initial.sessions as Session[], initial.issues, { force: true });
      stage = 'ready';
      await rpc.sendNotification('ready', {
        hubId: this.store.id,
        agentTools: !!executeAgentTool,
        workspaceDiscovery: !!executeAgentTool,
        workspaceSessionCreation: !!executeAgentTool,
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
  private saveCatalog(
    id: string,
    sessions: Session[],
    issues: SessionList['issues'],
    sync: DeviceCatalogSync = {},
  ) {
    const before = this.store.get(id);
    const old = before?.sessions ?? [];
    this.store.snapshot(id, sessions, issues);
    const force = sync.force || JSON.stringify(before?.issues ?? []) !== JSON.stringify(issues);
    this.events?.deviceCatalog(id, old, this.store.get(id)?.sessions ?? [], { ...sync, force });
  }
  async call<T>(
    id: string,
    method: string,
    params: object,
    registerOperation?: () => void,
  ): Promise<T> {
    const link = this.links.get(id);
    if (!link?.ready || link.socket.readyState !== link.socket.OPEN)
      throw new PierError('device_offline', '设备未连接，无法读取或操作原会话。', 503);
    registerOperation?.();
    try {
      return await link.rpc.sendRequest<T>(method, params);
    } catch (error) {
      return fromRpc(error, !!registerOperation);
    }
  }
  revoke(id: string) {
    const removed = this.store.revoke(id);
    this.links.get(id)?.socket.close(4003, 'device revoked');
    return removed;
  }
  async close() {
    for (const link of this.links.values()) link.socket.close(1001, 'hub stopping');
    this.links.clear();
  }
}
