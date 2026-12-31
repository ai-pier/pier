import { hostname } from 'node:os';
import { type FastifyRequest } from 'fastify';
import { sanitizeSharedDetail } from './access-helpers.ts';
import { PierError, isReadOnlyPermissionMode, type Detail, type SessionList } from '@ai-pier/core';
import type { PluginRouteOptions, TrustedCallerSession } from '@ai-pier/core/plugin';
import {
  type SessionIsolationMetadata,
  type SessionPermissionLock,
  type ShareGrant,
} from '../journal.ts';
import { resolveSessionOwner, type HubPrincipal, type HubSessionAction } from '../hub-policy.ts';
import type { SessionContext } from '../server.ts';
export function createAccessPolicy({
  hub,
  policy,
  journal,
  localDeviceId,
  pluginAllowCallFrom,
  isInternalAgentToolRequest,
  withRememberedPermission,
}: SessionContext) {
  const shareGrants = new WeakMap<object, ShareGrant & { token: string }>();
  const principals = new WeakMap<object, HubPrincipal>();
  const webSessionIds = new WeakMap<object, string>();
  const assetScopedRequests = new WeakSet<object>();
  function archiveScopeForPrincipal(principal?: HubPrincipal): string {
    if (!principal) return 'admin';
    if (principal.role === 'admin' && principal.id === 'admin') return 'admin';
    return `${principal.role}:${principal.id}`;
  }
  async function detailForRequest(req: FastifyRequest, detail: Detail) {
    const grant = shareGrants.get(req);
    const annotated = await withRememberedPermission(
      detail.session.id,
      detail,
      grant ? undefined : archiveScopeForPrincipal(principals.get(req)),
    );
    return grant ? sanitizeSharedDetail(annotated, grant) : annotated;
  }
  function requireAdmin(req: object) {
    if (principals.get(req)?.role !== 'admin') {
      throw new PierError('forbidden', '此操作仅限工作区管理员执行。', 403);
    }
  }
  function isDelegatedReadOnlyOwnerFromMaps(
    principalId: string,
    sessionId: string,
    isolations: ReadonlyMap<string, SessionIsolationMetadata>,
    locks: ReadonlyMap<string, SessionPermissionLock>,
  ): boolean {
    const meta = isolations.get(sessionId);
    if (!meta || meta.delegatedOwnerId !== principalId) return false;
    const lock = locks.get(sessionId);
    return Boolean(lock && isReadOnlyPermissionMode(lock.maxPermissionMode));
  }

  async function isDelegatedReadOnlyOwner(
    principalId: string,
    sessionId: string,
  ): Promise<boolean> {
    const meta = await journal.sessionIsolation(sessionId);
    if (!meta || meta.delegatedOwnerId !== principalId) return false;
    const lock = await journal.sessionPermissionLock(sessionId);
    return Boolean(lock && isReadOnlyPermissionMode(lock.maxPermissionMode));
  }

  async function filterCatalogForPrincipal<T extends SessionList>(
    list: T,
    principal?: HubPrincipal,
    options: { includeHidden?: boolean; archivedIds?: ReadonlySet<string> } = {},
  ): Promise<T> {
    const includeHidden = options.includeHidden === true;
    const archivedIds =
      options.archivedIds ??
      (await journal.archivedSessionIds(archiveScopeForPrincipal(principal)));
    const annotatedSessions = archivedIds.size
      ? list.sessions.map((s) => (archivedIds.has(s.id) ? { ...s, archived: true } : s))
      : list.sessions;
    if (!principal || principal.role === 'admin') {
      const visibleSessions = includeHidden
        ? annotatedSessions
        : annotatedSessions.filter((s) => s.visibility !== 'hidden');
      return visibleSessions === list.sessions ? list : { ...list, sessions: visibleSessions };
    }
    const [isolations, locks, ownedDevices] = await Promise.all([
      journal.allSessionIsolations(),
      journal.allSessionPermissionLocks(),
      hub?.store.list(principal.id) ?? [],
    ]);
    const owned = new Set(ownedDevices.map((d) => d.id));
    return {
      ...list,
      sessions: annotatedSessions.filter((s) => {
        if (!includeHidden && s.visibility === 'hidden') return false;
        if (s.device && owned.has(s.device.id)) return true;
        return isDelegatedReadOnlyOwnerFromMaps(principal.id, s.id, isolations, locks);
      }),
      issues: list.issues.filter((issue) => !!issue.deviceId && owned.has(issue.deviceId)),
    };
  }
  async function checkPrincipalSession(
    principal: HubPrincipal,
    action: HubSessionAction,
    sessionId: string,
    request?: FastifyRequest,
  ): Promise<boolean> {
    if (principal.role === 'admin') return true;
    if (
      (action === 'read' || action === 'reply' || action === 'fork-readonly') &&
      (await isDelegatedReadOnlyOwner(principal.id, sessionId))
    ) {
      return true;
    }
    const { deviceId, ownerId } = await resolveSessionOwner(hub, sessionId);
    if (policy?.authorizeSession) {
      try {
        return (
          (await policy.authorizeSession(principal, action, {
            sessionId,
            deviceId,
            ownerId,
            ...(request && { request }),
          })) === true
        );
      } catch {
        return false;
      }
    }
    return Boolean(ownerId && ownerId === principal.id);
  }
  async function authorizePrincipalSession(
    principal: HubPrincipal,
    action: HubSessionAction,
    sessionId: string,
    request?: FastifyRequest,
  ) {
    if (await checkPrincipalSession(principal, action, sessionId, request)) return;
    if (action === 'mention') {
      throw new PierError('mention_access_denied', '无权提及或引用目标会话。', 403);
    }
    throw new PierError('session_access_denied', '无权访问此会话。', 403);
  }
  async function authorizePluginResource(
    pluginId: string,
    req: unknown,
    action: 'read' | 'write' | 'manage',
    resource: { type: string; id: string; ownerId?: string; scopeKey?: string },
  ): Promise<boolean> {
    if (!req || typeof req !== 'object') return false;
    const principal = principals.get(req);
    if (!principal) return false;
    if (principal.role === 'admin') return true;
    if (resource.ownerId !== undefined && resource.ownerId === principal.id) return true;
    if (!policy?.authorizeResource) return false;
    try {
      return (
        (await policy.authorizeResource(principal, action, {
          pluginId,
          resourceType: resource.type,
          resourceId: resource.id,
          ...(resource.ownerId !== undefined && { ownerId: resource.ownerId }),
          ...(resource.scopeKey !== undefined && { scopeKey: resource.scopeKey }),
          request: req as FastifyRequest,
        })) === true
      );
    } catch {
      return false;
    }
  }
  const isRemoteDevice = (deviceId?: string) =>
    !!deviceId && deviceId !== (hub?.store.id ?? hostname());
  const assertDeviceOwner = async (req: object, deviceId: string) => {
    const principal = principals.get(req);
    if (principal?.role === 'user') {
      const target = await hub?.store.get(deviceId);
      if (!target) throw new PierError('device_not_found', '设备不存在。', 404);
      if (target.ownerId !== principal.id)
        throw new PierError('device_access_denied', '无权访问该设备。', 403);
    }
  };

  const routeOwner = Symbol('pier.plugin.route');
  const pluginRouteAuthenticators = new Map<
    string,
    { pluginId: string; authenticate: NonNullable<PluginRouteOptions['authenticateRequest']> }
  >();
  const pluginAuthenticated = new WeakMap<object, string>();
  const trustedCallers = new WeakMap<object, TrustedCallerSession>();
  const mcpRequests = new Map<string, number>();
  let mcpWindow = Date.now();
  const sessionCredentialHeader = 'x-pier-mcp-session-credential';
  function authenticateSessionMcp(req: FastifyRequest) {
    const credential = req.headers[sessionCredentialHeader];
    if (credential === undefined) return;
    const caller = typeof credential === 'string' && journal.sessionCredentials.resolve(credential);
    if (!caller) throw new PierError('unauthorized', '会话凭据无效。', 401);
    const route = req.method + ':' + req.routeOptions.url;
    const owner = (req.routeOptions.config as { [routeOwner]?: string })?.[routeOwner];
    if (owner === caller.restrictedPluginId) {
      if (caller.access === 'read' && req.method !== 'GET') {
        throw new PierError('forbidden', '只读会话凭据不允许执行写操作。', 403);
      }
      pluginAuthenticated.set(req, caller.restrictedPluginId);
    } else if (route !== 'GET:/api/agent/tools' && route !== 'POST:/api/agent/tools/:toolName') {
      throw new PierError('forbidden', '会话凭据仅允许访问所属插件。', 403);
    }
    if (!isInternalAgentToolRequest(req.headers)) {
      const now = Date.now();
      if (now - mcpWindow >= 60_000) {
        mcpRequests.clear();
        mcpWindow = now;
      }
      const count = (mcpRequests.get(caller.requestId) ?? 0) + 1;
      if (count > 120) throw new PierError('rate_limited', '会话工具请求过于频繁。', 429);
      mcpRequests.set(caller.requestId, count);
    }
    trustedCallers.set(req, caller);
  }
  function assertPluginCallScope(callerPluginId: string, targetPluginId: string) {
    if (callerPluginId === targetPluginId) return;
    if (pluginAllowCallFrom.get(targetPluginId)?.has(callerPluginId)) return;
    throw new PierError(
      'plugin_scope_denied',
      `插件 ${callerPluginId} 无权调用设备插件 ${targetPluginId}。`,
      403,
    );
  }
  async function assertPluginDeviceAccess(pluginId: string, request: unknown, deviceId: string) {
    if (request === undefined) return;
    if (shareGrants.has(request as object)) {
      throw new PierError('share_scope_denied', '外部分享凭证无权访问跨设备插件能力。', 403);
    }
    const principal = principals.get(request as object);
    if (!principal) {
      // Requests that passed a plugin-registered route authenticator (e.g. a
      // scoped one-time/stream capability token) have no tenant principal but
      // were already authenticated against a resource bound to this plugin.
      // The route handler additionally binds the grant to the exact resource.
      if (pluginAuthenticated.get(request as object) === pluginId) return;
      throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
    }
    if (principal.role === 'admin') return;
    if (deviceId === localDeviceId) {
      const ok = await authorizePluginResource(pluginId, request, 'write', {
        type: 'device',
        id: localDeviceId,
      });
      if (!ok) {
        throw new PierError('device_access_denied', '无权访问汇总中心本机设备。', 403);
      }
      return;
    }
    const target = await hub?.store.get(deviceId);
    if (!target) throw new PierError('device_not_found', '设备不存在。', 404);
    if (target.ownerId === principal.id) return;
    const ok = await authorizePluginResource(pluginId, request, 'write', {
      type: 'device',
      id: deviceId,
      ...(target.ownerId && { ownerId: target.ownerId }),
    });
    if (!ok) {
      throw new PierError('device_access_denied', '无权访问该设备。', 403);
    }
  }

  return {
    shareGrants,
    principals,
    webSessionIds,
    requireAdmin,
    isDelegatedReadOnlyOwner,
    archiveScopeForPrincipal,
    detailForRequest,
    filterCatalogForPrincipal,
    checkPrincipalSession,
    authorizePrincipalSession,
    authorizePluginResource,
    isRemoteDevice,
    assertDeviceOwner,
    assetScopedRequests,
    routeOwner,
    pluginRouteAuthenticators,
    pluginAuthenticated,
    trustedCallers,
    sessionCredentialHeader,
    authenticateSessionMcp,
    assertPluginCallScope,
    assertPluginDeviceAccess,
  };
}
