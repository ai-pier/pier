import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { accessLinkPattern } from '../journal.ts';
import { sanitizeDiagnosticErrorName } from '../diagnostic-allowlist.ts';
import { type PendingDeviceStream } from '../device-hub.ts';
import { localBrowserApprovalRoutes } from '../local-browser-approval.ts';
import { issueWebSessionForReply, registerPublicWebSessionRoutes } from './web-sessions.ts';
import {
  checkRequestOrigin,
  evaluateBrowserAuthRequest,
  matchesServiceToken,
  type BrowserAuthOriginOptions,
} from '../hub-policy.ts';
import {
  passwordSchema,
  shareIdParams,
  sharePasswordSchema,
  deviceEnrollBodySchema,
} from './schemas.ts';
import { passwordHash, verifyPasswordHash } from './access-helpers.ts';
import { resolveRequestVerifiedEndpoint } from './request-origin.ts';
import { resolveCookieBasePath } from '../plugin-asset-auth.ts';
import { registerHttpShutdownAdmission } from '../lifecycle/index.ts';
import type { ServerContext } from '../server.ts';

export function registerPublicRoutes({
  storage,
  hub,
  lanTls,
  localBrowserApproval,
  policy,
  isDraining,
  shutdownPhases,
  journal,
  serverVersion,
  getWebBuildId,
  allowedOrigins,
  serviceTokens,
  app,
  events,
  expected,
  executeAgentTool,
  authenticateSessionMcp,
  publishBusMessage,
  trustForwardedPrefix,
  publicBasePath,
}: ServerContext) {
  // The opaque preview frame renders vetted DOM instructions. Only its dedicated worker runs guest JS.
  // Allow blob: frames for first-party application/pdf artifact previews created by the web UI.
  // The single SHA-256 hash permits only the tiny synchronous theme-restore boot script in index.html
  // so dark mode never flashes white before JS executes, without relaxing script-src to 'unsafe-inline'.
  const themeInitScriptHash = "'sha256-8yUmbvIrGO81jEmSUQFMqYYqmNHI9l9BSRhbJILNZGM='";
  const appPolicy = `default-src 'self'; script-src 'self' 'wasm-unsafe-eval' ${themeInitScriptHash}; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'self'; frame-src 'self' blob:; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`;
  const previewPolicies = new Map([
    [
      '/assets/pier-html/frame.html',
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    ],
    ['/assets/pier-html/worker.js', "default-src 'none'; script-src 'wasm-unsafe-eval'"],
    [
      '/assets/pier-artifact-sandbox.html',
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    ],
  ]);
  const barrier = shutdownPhases.barrier;
  const readiness = shutdownPhases.readiness;
  const baseScopePath = publicBasePath ? `${publicBasePath}/` : '/';
  const trustProxyHeaders = trustForwardedPrefix === true;

  registerHttpShutdownAdmission({
    app,
    barrier,
    isDraining,
    baseScopePath,
    resolveBaseScopePath(req) {
      const prefix = resolveCookieBasePath(req, publicBasePath, trustProxyHeaders);
      return prefix ? `${prefix}/` : '/';
    },
    authenticateRequest: authenticateSessionMcp,
    applyHeaders(req, reply) {
      const pathname = req.url.split('?', 1)[0] ?? '/';
      reply
        .header('X-Request-Id', req.id)
        .header('Cache-Control', 'no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', previewPolicies.get(pathname) ?? appPolicy);
      const originCheck = checkRequestOrigin(req, allowedOrigins, {
        trustForwardedPrefix: trustProxyHeaders,
      });
      if (originCheck.corsOrigin) {
        reply
          .header('Access-Control-Allow-Origin', originCheck.corsOrigin)
          .header('Access-Control-Allow-Credentials', 'true')
          .header(
            'Access-Control-Expose-Headers',
            'ETag, X-Request-Id, Content-Disposition, X-Pier-CA-Fingerprint, X-Pier-CA-Expires-At, X-Pier-Web-Build, X-Pier-Maintenance, X-Pier-Lifecycle-State, X-Pier-Instance-Id, Retry-After',
          )
          .header('Vary', 'Origin');
      }
      return originCheck;
    },
  });
  app.setErrorHandler((error, req, reply) => {
    const native = error instanceof PierError;
    const validation =
      !native &&
      error instanceof Error &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= 400 &&
      error.statusCode < 500;
    const status = native ? error.status : validation ? Number(error.statusCode) : 500;
    const code = native ? error.code : validation ? 'invalid_request' : 'internal_error';
    req.log.warn(
      {
        code,
        status,
        route: req.routeOptions.url,
        ...(status === 500 && error instanceof Error
          ? {
              errorName: sanitizeDiagnosticErrorName(error.name),
              location: error.stack?.split('\n').slice(1, 4).join('\n'),
            }
          : {}),
      },
      'pier.request.failed',
    );
    reply.status(status).send({
      error: {
        code,
        message: native ? error.message : validation ? '请求格式无效' : '服务内部错误',
        ...(native && error.details !== undefined ? { details: error.details } : {}),
      },
      requestId: req.id,
    });
  });
  // Standard unauthenticated read-only liveness & readiness probes for containers / load balancers.
  app.get('/healthz', async (_req, reply) => {
    const webBuildId = await getWebBuildId();
    if (webBuildId) reply.header('X-Pier-Web-Build', webBuildId);
    return {
      ok: true,
      status: 'alive',
      version: serverVersion,
      ...(webBuildId && { webBuildId }),
    };
  });
  app.get('/readyz', async (req, reply) => {
    const drainingNow = isDraining() || !barrier.isAdmitting();
    const evaluation = await readiness.evaluate({
      draining: drainingNow,
      storagePing: async () =>
        storage
          ? await storage.ping()
          : (await journal.ping()) &&
            (hub ? await hub.store.ping() : true) &&
            (await events.ping()),
    });
    const webBuildId = evaluation.ok ? await getWebBuildId() : undefined;
    reply
      .header('X-Pier-Ready', evaluation.ok ? '1' : '0')
      .header('X-Pier-Lifecycle-State', drainingNow ? 'draining' : evaluation.status)
      .header('X-Pier-Instance-Id', barrier.instanceId)
      .header('X-Pier-Server-Version', serverVersion);
    if (webBuildId) {
      reply.header('X-Pier-Web-Build', webBuildId);
    }
    if (drainingNow) {
      reply
        .header('X-Pier-Maintenance', '1')
        .header('Retry-After', String(barrier.getRetryAfterSeconds()));
    }
    const wantDetail = (req.query as Record<string, unknown> | undefined)?.detail === '1';
    if (!evaluation.ok) {
      const payload = wantDetail
        ? {
            ok: false,
            status: evaluation.status,
            instanceId: barrier.instanceId,
            version: serverVersion,
            checks: evaluation.checks,
            activeLeases: barrier.activeCount(),
          }
        : { ok: false, status: evaluation.status };
      return reply.code(503).send(payload);
    }
    return wantDetail
      ? {
          ok: true,
          status: 'ready',
          instanceId: barrier.instanceId,
          version: serverVersion,
          ...(webBuildId && { webBuildId }),
          checks: evaluation.checks,
          activeLeases: barrier.activeCount(),
        }
      : { ok: true, status: 'ready' };
  });
  if (hub) {
    app.post<{ Body: { code: string; deviceId: string; name: string; token: string } }>(
      '/api/device-pair',
      {
        bodyLimit: 2048,
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['code', 'deviceId', 'name', 'token'],
            properties: {
              code: { type: 'string', pattern: accessLinkPattern },
              token: { type: 'string', pattern: accessLinkPattern },
              deviceId: { type: 'string', format: 'uuid' },
              name: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
        },
      },
      async (req) => {
        const fallbackEndpoint = resolveRequestVerifiedEndpoint(req, {
          hub,
          lanTls,
          trustForwardedPrefix,
          publicBasePath,
        });
        const result = await hub.store.redeem(
          req.body.code,
          req.body.deviceId,
          req.body.name,
          req.body.token,
          fallbackEndpoint,
        );
        if (hub.busy(req.body.deviceId)) hub.disconnect(req.body.deviceId);
        return result;
      },
    );
    app.post<{ Body: { deviceId: string; name: string; token: string; ownerId?: string } }>(
      '/api/device-enroll',
      {
        bodyLimit: 4096,
        schema: { body: deviceEnrollBodySchema },
      },
      async (req) => {
        const header = req.headers.authorization ?? '';
        const authBuf = Buffer.from(header);
        const isMaster = authBuf.length === expected.length && timingSafeEqual(authBuf, expected);
        const isAdmin = isMaster || matchesServiceToken(header, serviceTokens);
        const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
        let ownerId: string | undefined;
        let deviceName = req.body.name;
        if (isAdmin) {
          ownerId = req.body.ownerId;
        } else if (policy?.authenticateEnroll) {
          const enrolled = await policy.authenticateEnroll({
            request: req,
            bearerToken: bearer || undefined,
            deviceId: req.body.deviceId,
            name: req.body.name,
          });
          if (!enrolled?.ownerId?.trim()) {
            throw new PierError('unauthorized', '设备登录凭证无效。', 401);
          }
          ownerId = enrolled.ownerId.trim();
          if (enrolled.name?.trim()) deviceName = enrolled.name.trim();
        } else {
          throw new PierError('unauthorized', '当前服务未启用直接登录入网或凭证无效。', 401);
        }
        const endpoint = resolveRequestVerifiedEndpoint(req, {
          hub,
          lanTls,
          trustForwardedPrefix,
          publicBasePath,
        });
        const result = await hub.store.enroll(
          req.body.deviceId,
          deviceName,
          req.body.token,
          ownerId,
          endpoint,
        );
        if (hub.busy(req.body.deviceId)) hub.disconnect(req.body.deviceId);
        return {
          ...result,
          deviceId: req.body.deviceId,
          name: deviceName.trim(),
        };
      },
    );
    const pendingDeviceStreamByReq = new WeakMap<object, PendingDeviceStream>();
    app.register(async (wsScope) => {
      wsScope.get(
        '/api/device-link',
        {
          websocket: true,
          onRequest: async (req) => {
            const id = req.headers['x-pier-device'];
            const auth = req.headers.authorization;
            if (
              typeof id !== 'string' ||
              !auth?.startsWith('Bearer ') ||
              !(await hub.store.authorized(id, auth.slice(7)))
            )
              throw new PierError('unauthorized', '设备凭证无效。', 401);
            if (await hub.store.joined())
              throw new PierError('node_not_hub', '此设备不是汇总中心。', 409);
            if (hub.busy(id)) throw new PierError('device_connected', '此设备已有连接。', 409);
          },
        },
        (socket, req) => {
          const id = String(req.headers['x-pier-device']);
          const endpoint = resolveRequestVerifiedEndpoint(req, {
            hub,
            lanTls,
            trustForwardedPrefix,
            publicBasePath,
          });
          if (endpoint?.origin && hub.store.setLastVerifiedPin) {
            void Promise.resolve(
              hub.store.setLastVerifiedPin(id, endpoint.pin ?? null, endpoint.origin),
            ).catch((error) => {
              req.log.warn(
                { deviceId: id, error: error instanceof Error ? error.message : String(error) },
                'pier.device.verified_endpoint_update_failed',
              );
            });
          }
          void hub.attach(id, socket, executeAgentTool);
        },
      );
      wsScope.get(
        '/api/device-stream',
        {
          websocket: true,
          onRequest: async (req) => {
            const id = req.headers['x-pier-device'];
            const auth = req.headers.authorization;
            if (
              typeof id !== 'string' ||
              !auth?.startsWith('Bearer ') ||
              !(await hub.store.authorized(id, auth.slice(7)))
            )
              throw new PierError('unauthorized', '设备凭证无效。', 401);
            if (await hub.store.joined())
              throw new PierError('node_not_hub', '此设备不是汇总中心。', 409);
            if (!req.ws)
              throw new PierError('upgrade_required', '此接口仅支持 WebSocket 升级连接。', 426);
            const headerTicket = req.headers['x-pier-stream-ticket'];
            const queryTicket = (req.query as Record<string, unknown> | undefined)?.ticket;
            const ticket =
              typeof headerTicket === 'string'
                ? headerTicket
                : typeof queryTicket === 'string'
                  ? queryTicket
                  : '';
            const pending = hub.consumeDeviceStreamTicket(ticket, id);
            pendingDeviceStreamByReq.set(req, pending);
          },
        },
        (socket, req) => {
          const pending = pendingDeviceStreamByReq.get(req);
          if (!pending) {
            socket.close(4001, 'invalid stream ticket');
            return;
          }
          hub.attachDeviceStream(pending, socket);
        },
      );
    });
  }
  const cookieOptions = {
    publicBasePath,
    trustForwardedPrefix: trustForwardedPrefix === true,
  };
  if (localBrowserApproval) {
    localBrowserApprovalRoutes(app, journal, localBrowserApproval, cookieOptions);
  }
  function assertBrowserAuthOrigin(
    req: FastifyRequest,
    message: string,
    options?: BrowserAuthOriginOptions,
  ) {
    const check = evaluateBrowserAuthRequest(req, allowedOrigins, {
      ...options,
      trustForwardedPrefix: trustProxyHeaders,
    });
    if (!check.allowed) {
      req.log.warn(
        {
          route: req.routeOptions.url,
          reason: check.reason,
          hasOrigin: check.diagnostics.hasOrigin,
          secFetchSite: check.diagnostics.secFetchSite,
          hasSameOriginReferer: check.diagnostics.hasSameOriginReferer,
        },
        'pier.auth.origin_denied',
      );
      throw new PierError('origin_denied', message, 403);
    }
  }
  app.get('/api/access/password/status', async () => ({
    enabled: !!(await journal.passwordVerifier()),
  }));
  app.post<{ Body: { password: string } }>(
    '/api/access/password/login',
    {
      bodyLimit: 8192,
      onRequest: async (req) => {
        assertBrowserAuthOrigin(req, '请在工作区页面登录。');
      },
      schema: { body: passwordSchema },
    },
    async (req, reply) => {
      await journal.takePasswordAttempt();
      const verifier = await journal.passwordVerifier();
      if (!verifier) throw new PierError('password_unavailable', '尚未设置访问密码。', 401);
      const [salt, encoded] = verifier.split(':');
      const actual = await passwordHash(req.body.password, salt);
      const expectedHash = Buffer.from(encoded, 'base64url');
      if (actual.length !== expectedHash.length || !timingSafeEqual(actual, expectedHash))
        throw new PierError('invalid_password', '密码不正确，请重新输入。', 401);
      if ((await journal.passwordVerifier()) !== verifier)
        throw new PierError('password_changed', '密码已更改，请重新登录。', 401);
      return issueWebSessionForReply({
        journal,
        req,
        reply,
        authMethod: 'password',
        cookieOptions,
      });
    },
  );
  app.post<{ Body: { invite: string } }>(
    '/api/access/redeem',
    {
      bodyLimit: 1024,
      onRequest: async (req) => {
        assertBrowserAuthOrigin(req, '请在工作区页面打开授权链接。');
      },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['invite'],
          properties: { invite: { type: 'string', pattern: accessLinkPattern } },
        },
      },
    },
    async (req, reply) => {
      await journal.redeemAccessLink(req.body.invite);
      return issueWebSessionForReply({
        journal,
        req,
        reply,
        authMethod: 'invite',
        cookieOptions,
      });
    },
  );
  registerPublicWebSessionRoutes({
    app,
    journal,
    expected,
    cookieOptions,
    assertBrowserAuthOrigin: (req, message) => assertBrowserAuthOrigin(req, message),
    onSessionRevoked: (sessionId) => publishBusMessage({ type: 'web_session.revoked', sessionId }),
  });
  app.get<{ Params: { shareId: string } }>(
    '/share/:shareId',
    { schema: { params: shareIdParams } },
    async (req, reply) =>
      reply
        .code(302)
        .header('Location', '/#share=' + req.params.shareId)
        .send(),
  );
  app.get<{ Params: { shareId: string } }>(
    '/api/shares/:shareId/status',
    { schema: { params: shareIdParams } },
    async (req) => {
      const share = await journal.getSessionShare(req.params.shareId);
      if (!share) throw new PierError('share_not_found', '该分享链接无效、已过期或已被撤销。', 404);
      return { available: true, mode: share.mode, expiresAt: share.expiresAt };
    },
  );
  app.post<{ Params: { shareId: string }; Body: { password: string } }>(
    '/api/shares/:shareId/login',
    {
      bodyLimit: 8192,
      onRequest: async (req) => {
        assertBrowserAuthOrigin(req, '请在分享页面输入访问密码。', {
          allowHeaderlessClient: true,
        });
      },
      schema: { params: shareIdParams, body: sharePasswordSchema },
    },
    async (req) => {
      await journal.takePasswordAttempt();
      const share = await journal.getSessionShare(req.params.shareId);
      if (!share) throw new PierError('share_not_found', '该分享链接无效、已过期或已被撤销。', 404);
      if (!(await verifyPasswordHash(req.body.password, share.verifier)))
        throw new PierError('invalid_password', '分享密码不正确，请重新输入。', 401);
      const issued = await journal.issueShareSession(share.id, share.verifier);
      if (!issued) throw new PierError('share_changed', '分享状态已变更，请重新输入密码。', 401);
      return issued;
    },
  );
}
