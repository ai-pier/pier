import { randomBytes } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type {
  ConsumedPluginStreamTicket,
  IssuedPluginStreamTicket,
  PierDeviceStream,
  PluginPrincipal,
  PluginRouteOptions,
  PluginStreamTicketOptions,
} from '@ai-pier/core/plugin';
import type { ActivePluginWsEntry, ExtensionWebSocketRegistration } from './plugin-stream-types.ts';
import type { AccessContext } from '../server.ts';
import type { PluginHostBindings } from '../plugin-server.ts';
import { createPluginDeviceBindings } from './plugin-device-bindings.ts';

export function createPluginStreams(context: AccessContext) {
  const { hub, journal, shareGrants, principals, webSessionIds, eventBus } = context;
  const extensionRouteRegistrations: Array<{
    pluginId: string;
    register: (api: unknown) => void;
    allowUserPrincipals: boolean;
    authenticateRequest?: PluginRouteOptions['authenticateRequest'];
    allowRequestAs?: PluginRouteOptions['allowRequestAs'];
  }> = [];
  const extensionWebSocketRegistrations: ExtensionWebSocketRegistration[] = [];
  const pluginWsRoutes = new Map<string, ExtensionWebSocketRegistration>();
  const activePluginWsConnections = new Set<ActivePluginWsEntry>();
  const activePluginWsSessionIds = new WeakMap<ActivePluginWsEntry, string>();
  const wsConsumedTickets = new WeakMap<object, ConsumedPluginStreamTicket>();
  const ticketWebSessionIds = new WeakMap<ConsumedPluginStreamTicket, string>();
  const pluginStreamTickets = new Map<string, ConsumedPluginStreamTicket>();
  const DEFAULT_WS_TICKET_TTL_MS = 30_000;
  const MAX_PENDING_WS_TICKETS = 4096;
  const forbiddenWsQueryTokenKeys = new Set([
    'token',
    'access_token',
    'auth',
    'authorization',
    'master_token',
    'session_token',
    'api_key',
    'apikey',
    'key',
  ]);
  const unsubscribeDeviceDisconnect = hub?.onDeviceDisconnect((disconnectedDeviceId) => {
    for (const entry of [...activePluginWsConnections]) {
      if (entry.getDeviceId() === disconnectedDeviceId) {
        entry.revoke(4001, 'device offline');
      }
    }
  });
  const deviceStreamsBySession = new Map<string, Set<() => void>>();
  async function openSessionDeviceStream(
    request: unknown,
    signal: AbortSignal | undefined,
    open: (signal: AbortSignal | undefined) => Promise<PierDeviceStream>,
  ): Promise<PierDeviceStream> {
    const sessionId = webSessionIds.get(request as object);
    if (!sessionId) return open(signal);

    // Subscribe before reading durable state so a revocation cannot slip between
    // request authentication, the active check and transport handoff.
    const entries = deviceStreamsBySession.get(sessionId) ?? new Set<() => void>();
    deviceStreamsBySession.set(sessionId, entries);
    const controller = new AbortController();
    let stream: PierDeviceStream | undefined;
    const revoke = () => {
      if (stream) stream.close(4001, 'session revoked');
      else {
        unregister();
        controller.abort();
      }
    };
    const unregister = () => {
      if (entries.delete(revoke) && !entries.size) deviceStreamsBySession.delete(sessionId);
    };
    entries.add(revoke);
    try {
      if (!(await journal.webSessions?.isActive(sessionId)) || controller.signal.aborted) {
        throw new PierError('unauthorized', '登录会话已失效，请重新登录。', 401);
      }
      stream = await open(
        signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      );
      if (controller.signal.aborted) {
        stream.close(4001, 'session revoked');
        throw new PierError('unauthorized', '登录会话已失效，请重新登录。', 401);
      }
      stream.onClose(unregister);
      return stream;
    } catch (error) {
      unregister();
      throw error;
    }
  }
  function revokeWebSessionPluginStreams(revokedSessionId: string): void {
    for (const [key, ticket] of pluginStreamTickets.entries()) {
      if (ticketWebSessionIds.get(ticket) === revokedSessionId) {
        pluginStreamTickets.delete(key);
      }
    }
    for (const entry of [...activePluginWsConnections]) {
      if (activePluginWsSessionIds.get(entry) === revokedSessionId) {
        entry.revoke(4001, 'session revoked');
      }
    }
    // WS close callbacks may also release their device streams.
    const entries = deviceStreamsBySession.get(revokedSessionId);
    if (entries) {
      for (const revoke of [...entries]) revoke();
    }
  }
  const unsubscribeWebSessionRevoked = eventBus.subscribe((message) => {
    if (message.type === 'web_session.revoked') {
      revokeWebSessionPluginStreams(message.sessionId);
    }
  });
  function pruneExpiredStreamTickets() {
    const now = Date.now();
    for (const [key, value] of pluginStreamTickets.entries()) {
      if (value.expiresAt <= now) pluginStreamTickets.delete(key);
    }
  }
  function normalizePluginWsPath(
    pluginId: string,
    rawPath: string,
  ): {
    apiPath: string;
    fullUrl: string;
  } {
    if (typeof rawPath !== 'string') {
      throw new PierError('invalid_request', 'WebSocket 路径必须是字符串。', 400);
    }
    const trimmed = rawPath.trim().replace(/^\/+/, '');
    if (
      !trimmed ||
      trimmed.includes('..') ||
      trimmed.includes('?') ||
      trimmed.includes('#') ||
      /\s/.test(trimmed) ||
      trimmed === 'web' ||
      trimmed.startsWith('web/')
    ) {
      throw new PierError('invalid_request', `无效的插件 WebSocket 路径: ${rawPath}`, 400);
    }
    const apiPath = `/plugins/${encodeURIComponent(pluginId)}/${trimmed}`;
    return { apiPath, fullUrl: '/api' + apiPath };
  }
  function issuePluginStreamTicket(
    pluginId: string,
    options?: PluginStreamTicketOptions,
  ): IssuedPluginStreamTicket {
    if (options?.request) {
      if (shareGrants.has(options.request as object)) {
        throw new PierError('share_scope_denied', '外部分享凭证无权签发数据流连接凭证。', 403);
      }
    }
    let principal: PluginPrincipal | undefined;
    if (options?.request) {
      principal = principals.get(options.request as object);
      if (!principal) {
        throw new PierError('unauthorized', '签发连接凭证需要已认证用户身份。', 401);
      }
    } else if (options?.principal) {
      if (
        !options.principal.id?.trim() ||
        (options.principal.role !== 'admin' && options.principal.role !== 'user')
      ) {
        throw new PierError('invalid_request', '无效的主体身份。', 400);
      }
      principal = { ...options.principal };
    } else {
      principal = { id: 'admin', role: 'admin' };
    }
    let metadata: Readonly<Record<string, unknown>> | undefined;
    if (options?.metadata !== undefined) {
      if (
        !options.metadata ||
        Object.getPrototypeOf(options.metadata) !== Object.prototype ||
        Buffer.byteLength(JSON.stringify(options.metadata)) > 16_384
      ) {
        throw new PierError(
          'invalid_request',
          'ticket metadata 须为不超过 16 KiB 的 JSON 对象。',
          400,
        );
      }
      metadata = Object.freeze(
        JSON.parse(JSON.stringify(options.metadata)) as Record<string, unknown>,
      );
    }
    const ttlMs =
      options?.ttlMs === undefined ? DEFAULT_WS_TICKET_TTL_MS : Math.trunc(options.ttlMs);
    if (!Number.isFinite(ttlMs) || ttlMs < 1_000 || ttlMs > DEFAULT_WS_TICKET_TTL_MS) {
      throw new PierError('invalid_request', 'ticket ttlMs 须为 1000 至 30000 毫秒。', 400);
    }
    pruneExpiredStreamTickets();
    if (pluginStreamTickets.size >= MAX_PENDING_WS_TICKETS) {
      throw new PierError('too_many_tickets', '待消费连接凭证数量已达上限。', 429);
    }
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const ticket = randomBytes(32).toString('base64url');
    const record: ConsumedPluginStreamTicket = {
      pluginId,
      principal,
      ...(options?.resource && { resource: { ...options.resource } }),
      ...(options?.deviceId && { deviceId: options.deviceId }),
      ...(metadata && { metadata }),
      issuedAt: now,
      expiresAt,
    };
    const webSessionId = options?.request
      ? webSessionIds.get(options.request as object)
      : undefined;
    if (webSessionId) {
      ticketWebSessionIds.set(record, webSessionId);
    }
    pluginStreamTickets.set(ticket, record);
    return {
      ticket,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlMs,
    };
  }
  function consumePluginStreamTicket(
    pluginId: string,
    ticket: string,
  ): ConsumedPluginStreamTicket | undefined {
    if (!ticket || typeof ticket !== 'string') return undefined;
    const entry = pluginStreamTickets.get(ticket);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      pluginStreamTickets.delete(ticket);
      return undefined;
    }
    if (entry.pluginId !== pluginId) return undefined;
    pluginStreamTickets.delete(ticket);
    return entry;
  }

  const streamBindings: Pick<
    PluginHostBindings,
    'registerWebSocket' | 'issueStreamTicket' | 'consumeStreamTicket'
  > = {
    registerWebSocket(pluginId, path, handler, options) {
      if (typeof handler !== 'function') {
        throw new Error(`Invalid WebSocket handler for plugin ${pluginId}`);
      }
      const { apiPath, fullUrl } = normalizePluginWsPath(pluginId, path);
      if (extensionWebSocketRegistrations.some((reg) => reg.fullUrl === fullUrl)) {
        throw new Error(`Duplicate plugin WebSocket route: ${fullUrl}`);
      }
      const ticketQueryParam = options?.ticketQueryParam?.trim() || 'ticket';
      if (forbiddenWsQueryTokenKeys.has(ticketQueryParam.toLowerCase())) {
        throw new Error(`Invalid ticketQueryParam name: ${ticketQueryParam}`);
      }
      const activeConnections = new Set<ActivePluginWsEntry>();
      const registration: ExtensionWebSocketRegistration = {
        pluginId,
        path: apiPath,
        fullUrl,
        handler,
        allowUserPrincipals: options?.allowUserPrincipals === true,
        requireTicket: options?.requireTicket !== false,
        ticketQueryParam,
        resourceAction: options?.resourceAction ?? 'read',
        allowOfflineDevice: options?.allowOfflineDevice === true,
        authorize: options?.authorize,
        activeConnections,
      };
      extensionWebSocketRegistrations.push(registration);
      return {
        revoke(filter, reason = 'connection revoked') {
          let closedCount = 0;
          for (const entry of [...activeConnections]) {
            const match =
              !filter ||
              filter({
                principal: entry.principal,
                deviceId: entry.getDeviceId(),
                metadata: entry.metadata,
              });
            if (match) {
              entry.revoke(4003, reason);
              closedCount++;
            }
          }
          return closedCount;
        },
        activeCount() {
          return activeConnections.size;
        },
      };
    },
    issueStreamTicket: issuePluginStreamTicket,
    consumeStreamTicket: consumePluginStreamTicket,
  };
  return {
    extensionRouteRegistrations,
    extensionWebSocketRegistrations,
    pluginWsRoutes,
    activePluginWsConnections,
    activePluginWsSessionIds,
    wsConsumedTickets,
    ticketWebSessionIds,
    pluginStreamTickets,
    forbiddenWsQueryTokenKeys,
    unsubscribeDeviceDisconnect,
    unsubscribeWebSessionRevoked,
    streamBindings: {
      ...streamBindings,
      ...createPluginDeviceBindings({ ...context, openSessionDeviceStream }),
    },
    consumePluginStreamTicket,
  };
}
