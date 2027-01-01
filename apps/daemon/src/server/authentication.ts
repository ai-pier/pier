import { timingSafeEqual } from 'node:crypto';
import { type FastifyRequest } from 'fastify';
import { pluginManagementRoutes } from '../plugin-management-routes.ts';
import { runtimeManagementRoutes } from '../runtime-management-routes.ts';
import { workspaceRestartRoutes } from '../workspace-restart-routes.ts';
import { PierError, isLogicalTarget } from '@ai-pier/core';
import type { ConsumedPluginStreamTicket } from '@ai-pier/core/plugin';
import { authorizedAsset } from '../plugin-server.ts';
import { checkRequestOrigin, matchesServiceToken } from '../hub-policy.ts';
import { assertShareScope, sessionActionForRoute } from './access-helpers.ts';
import { registerAuthenticatedWebSessionRoutes } from './web-sessions.ts';
import type { ExtensionWebSocketRegistration } from './plugin-stream-types.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';
export function registerAuthentication(
  api: FastifyInstance,
  {
    hub,
    policy,
    pluginManagement,
    runtimeManagement,
    workspaceRestart,
    journal,
    allowedOrigins,
    serviceTokens,
    localDeviceId,
    expected,
    internalPrincipal,
    requestAsRoutes,
    assetScopedRequests,
    collectPluginFailures,
    collectRuntimeFailures,
    shareGrants,
    principals,
    webSessionIds,
    requireAdmin,
    publicBasePath,
    trustForwardedPrefix,
    authorizePrincipalSession,
    authorizePluginResource,
    pluginRouteAuthenticators,
    pluginAuthenticated,
    trustedCallers,
    assertPluginDeviceAccess,
    pluginWsRoutes,
    wsConsumedTickets,
    ticketWebSessionIds,
    forbiddenWsQueryTokenKeys,
    consumePluginStreamTicket,
    publishBusMessage,
    sessionGroups,
  }: ServerContext,
) {
  const trustProxyHeaders = trustForwardedPrefix === true;
  async function authenticatePluginWebSocketRequest(
    req: FastifyRequest,
    wsReg: ExtensionWebSocketRegistration,
  ) {
    const originCheck = checkRequestOrigin(req, allowedOrigins, {
      trustForwardedPrefix: trustProxyHeaders,
    });
    if (
      !originCheck.allowed ||
      (!originCheck.corsOrigin && req.headers['sec-fetch-site'] === 'cross-site')
    ) {
      throw new PierError('origin_denied', 'WebSocket 请求来源未在允许列表中。', 403);
    }
    const queryObj = (req.query ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(queryObj)) {
      if (forbiddenWsQueryTokenKeys.has(key.toLowerCase())) {
        throw new PierError(
          'query_token_forbidden',
          'WebSocket URL 查询参数禁止传递长期访问凭证，请改用一次性短时 ticket。',
          401,
        );
      }
    }
    const header = req.headers.authorization ?? '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (bearer && (await journal.resolveShareSession(bearer))) {
      throw new PierError('share_scope_denied', '外部分享凭证无权访问插件 WebSocket。', 403);
    }
    if (!req.ws) {
      throw new PierError('upgrade_required', '此接口仅支持 WebSocket 升级连接。', 426);
    }
    const rawTicket = queryObj[wsReg.ticketQueryParam];
    let consumed: ConsumedPluginStreamTicket | undefined;
    if (rawTicket !== undefined) {
      if (typeof rawTicket !== 'string') {
        throw new PierError('invalid_stream_ticket', '一次性连接凭证格式无效。', 401);
      }
      consumed = consumePluginStreamTicket(wsReg.pluginId, rawTicket);
      if (!consumed) {
        throw new PierError('invalid_stream_ticket', '一次性连接凭证无效、已过期或已使用。', 401);
      }
      const ticketWebSessionId = ticketWebSessionIds.get(consumed);
      if (ticketWebSessionId) {
        if (journal.webSessions && !(await journal.webSessions.isActive(ticketWebSessionId))) {
          throw new PierError('invalid_stream_ticket', '登录会话已失效，请重新登录。', 401);
        }
        webSessionIds.set(req, ticketWebSessionId);
      }
      principals.set(req, consumed.principal);
      wsConsumedTickets.set(req, consumed);
    } else if (wsReg.requireTicket) {
      throw new PierError('missing_stream_ticket', '缺少一次性 WebSocket 连接凭证。', 401);
    } else {
      const authorization = Buffer.from(header);
      const validMaster =
        authorization.length === expected.length && timingSafeEqual(authorization, expected);
      const validService = !validMaster && matchesServiceToken(header, serviceTokens);
      const webSession =
        !validMaster && !validService && bearer
          ? await journal.webSessions?.resolveAccess(bearer)
          : undefined;
      if (webSession) {
        webSessionIds.set(req, webSession.id);
        principals.set(req, { id: 'admin', role: 'admin' });
      } else if (
        validMaster ||
        validService ||
        (bearer && (await journal.hasPasswordSession(bearer)))
      ) {
        principals.set(req, { id: 'admin', role: 'admin' });
      } else {
        const resolved = policy?.resolvePrincipal ? await policy.resolvePrincipal(req) : undefined;
        if (!resolved) {
          throw new PierError('unauthorized', 'WebSocket 连接未通过身份认证。', 401);
        }
        principals.set(req, resolved);
      }
    }
    const principal = principals.get(req);
    if (!principal) {
      throw new PierError('unauthorized', 'WebSocket 连接未通过身份认证。', 401);
    }
    if (principal.role !== 'admin' && !wsReg.allowUserPrincipals) {
      throw new PierError('forbidden', '此插件 WebSocket 仅限工作区管理员访问。', 403);
    }
    if (consumed?.resource && principal.role === 'user') {
      const allowed = await authorizePluginResource(
        wsReg.pluginId,
        req,
        wsReg.resourceAction,
        consumed.resource,
      );
      if (!allowed) {
        throw new PierError('forbidden', '无权访问目标插件资源。', 403);
      }
    }
    if (consumed?.deviceId) {
      await assertPluginDeviceAccess(wsReg.pluginId, req, consumed.deviceId);
      if (
        !wsReg.allowOfflineDevice &&
        consumed.deviceId !== localDeviceId &&
        !hub?.online(consumed.deviceId)
      ) {
        throw new PierError('device_offline', '目标设备未在线。', 503);
      }
    }
    if (wsReg.authorize) {
      let allowed = false;
      try {
        allowed =
          (await wsReg.authorize({
            request: req,
            principal,
            ...(consumed && { ticket: consumed }),
            authorizeResource: (action, resource) =>
              authorizePluginResource(wsReg.pluginId, req, action, resource),
          })) === true;
      } catch {
        allowed = false;
      }
      if (!allowed) {
        throw new PierError('forbidden', 'WebSocket 访问未获授权。', 403);
      }
    }
  }
  async function resolveFallbackAuth(req: FastifyRequest): Promise<boolean> {
    const resolved = policy?.resolvePrincipal ? await policy.resolvePrincipal(req) : undefined;
    if (resolved) {
      principals.set(req, resolved);
      return true;
    }
    const routeKey = req.routeOptions.url
      ? `${req.method.toUpperCase()}:${req.routeOptions.url}`
      : '';
    const pluginAuth = routeKey ? pluginRouteAuthenticators.get(routeKey) : undefined;
    if (pluginAuth) {
      let ok = false;
      try {
        ok = (await pluginAuth.authenticate(req)) === true;
      } catch {
        ok = false;
      }
      if (ok) {
        pluginAuthenticated.set(req, pluginAuth.pluginId);
        return false;
      }
    }
    throw new PierError(
      'unauthorized',
      '请在运行服务的机器上用 Pier 的 open 命令获取授权链接',
      401,
    );
  }
  api.addHook('onRequest', async (req) => {
    if (
      !checkRequestOrigin(req, allowedOrigins, { trustForwardedPrefix: trustProxyHeaders }).allowed
    ) {
      throw new PierError('origin_denied', '请求来源与本地服务不一致', 403);
    }
    if (trustedCallers.has(req)) return;
    // Native browser navigation has no Bearer header. Only this handler consumes CA tickets.
    if (
      req.method === 'GET' &&
      req.routeOptions.url === '/api/devices/lan-exposure/ca-ticket/:token/:filename'
    )
      return;
    const wsReg = req.routeOptions.url ? pluginWsRoutes.get(req.routeOptions.url) : undefined;
    if (wsReg) {
      await authenticatePluginWebSocketRequest(req, wsReg);
      return;
    }
    const header = req.headers.authorization ?? '';
    const authorization = Buffer.from(header);
    const validMaster =
      authorization.length === expected.length && timingSafeEqual(authorization, expected);
    const validService = !validMaster && matchesServiceToken(header, serviceTokens);
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
    const assetScope = !header ? authorizedAsset(req, journal.token) : undefined;
    if (assetScope) assetScopedRequests.add(req);
    if (validMaster) {
      const internalSecret = req.headers['x-pier-internal-secret'];
      const internalNonce = req.headers['x-pier-internal-principal'];
      if (typeof internalSecret === 'string' && typeof internalNonce === 'string') {
        const scoped = internalPrincipal(req.headers, internalNonce);
        if (!scoped) {
          throw new PierError('unauthorized', '内部调用上下文无效。', 401);
        }
        const origin = req.headers['x-pier-internal-origin'];
        if (origin === 'human' || origin === 'automation') {
          requestAsRoutes.assertMatched(req.method, req.routeOptions.url);
        }
        principals.set(req, scoped);
      } else {
        principals.set(req, { id: 'admin', role: 'admin' });
      }
    } else if (assetScope === 'admin' || validService) {
      principals.set(req, { id: 'admin', role: 'admin' });
    } else if (bearer) {
      const webSession = await journal.webSessions?.resolveAccess(bearer);
      if (webSession) {
        webSessionIds.set(req, webSession.id);
        principals.set(req, { id: 'admin', role: 'admin' });
      } else if (await journal.hasPasswordSession(bearer)) {
        principals.set(req, { id: 'admin', role: 'admin' });
      } else {
        const grant = await journal.resolveShareSession(bearer);
        if (grant) {
          shareGrants.set(req, { ...grant, token: bearer });
          assertShareScope(
            grant,
            req.method,
            req.routeOptions.url,
            req.params as Record<string, unknown> | undefined,
            req.query as Record<string, unknown> | undefined,
          );
          return;
        }
        if (!(await resolveFallbackAuth(req))) return;
      }
    } else if (assetScope === 'user') {
      principals.set(req, { id: 'plugin-assets', role: 'user' });
    } else {
      if (!(await resolveFallbackAuth(req))) return;
    }
    const principal = principals.get(req);
    if (principal?.role === 'user') {
      const check = sessionActionForRoute(
        req.method,
        req.routeOptions.url,
        req.params as Record<string, unknown> | undefined,
        req.query as Record<string, unknown> | undefined,
      );
      if (check) {
        let authSessionId = check.sessionId;
        if (isLogicalTarget(authSessionId)) {
          const resolved = await sessionGroups.resolveTarget(authSessionId);
          authSessionId = resolved.resolvedSessionId;
        }
        await authorizePrincipalSession(principal, check.action, authSessionId, req);
      }
    }
  });
  api.get('/access', async (req) => {
    const principal = principals.get(req);
    if (principal) {
      return { id: principal.id, role: principal.role, isAdmin: principal.role === 'admin' };
    }
    // Scoped share credentials are never administrators for local probing.
    if (shareGrants.has(req)) return { role: 'user' as const, isAdmin: false };
    throw new PierError('unauthorized', '请先完成身份认证。', 401);
  });
  registerAuthenticatedWebSessionRoutes({
    api,
    journal,
    requireAdmin,
    webSessionIds,
    cookieOptions: {
      publicBasePath,
      trustForwardedPrefix: trustProxyHeaders,
    },
    onSessionRevoked: (sessionId) => publishBusMessage({ type: 'web_session.revoked', sessionId }),
  });
  if (pluginManagement)
    pluginManagementRoutes(
      api,
      requireAdmin,
      pluginManagement,
      collectPluginFailures,
      workspaceRestart,
    );
  if (runtimeManagement)
    runtimeManagementRoutes(api, requireAdmin, runtimeManagement, workspaceRestart, () =>
      collectRuntimeFailures(),
    );
  workspaceRestartRoutes(api, requireAdmin, workspaceRestart);
}
