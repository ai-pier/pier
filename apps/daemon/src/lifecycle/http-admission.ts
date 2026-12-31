import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { buildDaemonMaintenanceHtml } from './maintenance-page.ts';
import type { ShutdownBarrier, ShutdownLease, ShutdownResource } from './shutdown-barrier.ts';

export interface HttpAdmissionOptions {
  readonly app: FastifyInstance;
  readonly barrier: ShutdownBarrier;
  readonly isDraining: () => boolean;
  readonly baseScopePath: string;
  readonly resolveBaseScopePath?: (req: FastifyRequest) => string;
  readonly authenticateRequest: (req: FastifyRequest) => void;
  readonly applyHeaders: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => { allowed: boolean; corsOrigin?: string };
}

function isExemptHealthProbe(pathname: string): boolean {
  return pathname === '/healthz' || pathname === '/readyz';
}

function isLongLivedStreamRequest(req: FastifyRequest, pathname: string): boolean {
  const lowerPath = pathname.toLowerCase();
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  const accept = String(req.headers.accept ?? '').toLowerCase();
  return (
    lowerPath === '/api/events' ||
    lowerPath === '/api/device-link' ||
    lowerPath === '/api/device-stream' ||
    upgrade === 'websocket' ||
    accept.includes('text/event-stream') ||
    lowerPath.includes('/stream')
  );
}

function isAppShellNavigationRequest(
  req: FastifyRequest,
  pathname: string,
  basePath: string,
): boolean {
  if (req.method !== 'GET') return false;
  const accept = String(req.headers.accept ?? '').toLowerCase();
  if (!accept.includes('text/html') || accept.startsWith('application/json')) return false;
  const scope = basePath.endsWith('/') ? basePath : basePath + '/';
  const trimmed = scope.length > 1 ? scope.slice(0, -1) : scope;
  return (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === scope ||
    pathname === scope + 'index.html' ||
    pathname === trimmed
  );
}

function classifyLeaseResource(pathname: string): ShutdownResource {
  if (pathname.startsWith('/api/plugins/')) return 'plugin';
  if (pathname.startsWith('/api/sessions') || pathname.startsWith('/api/agent')) return 'broker';
  if (pathname.startsWith('/api/')) return 'storage';
  return 'http';
}

function buildMaintenanceRejectError(retryAfterSec: number): PierError {
  return new PierError('server_shutting_down', '服务正在关闭，暂不接受新的请求。', 503, undefined, {
    maintenance: true,
    retryAfterSec,
  });
}

/**
 * Attach atomic HTTP admission gating and `AsyncLocalStorage` work-lease tracking onto Fastify.
 *
 * - Runs synchronously at `onRequest` before route handlers touch plugins, Broker, or storage.
 * - Already-admitted requests keep an unforgeable ALS lease across body parsing (`preValidation`
 *   & `preHandler`) so nested internal `app.inject()` sub-calls succeed even after drain starts.
 * - New external traffic during drain receives `503` + `Retry-After` + `Cache-Control: no-store`
 *   + `X-Pier-Maintenance: 1` (minimal static maintenance HTML for app-shell GET navigations).
 * - Long-lived streams (SSE / WebSocket) are tracked in a separate non-blocking stream bucket.
 */
export function registerHttpShutdownAdmission({
  app,
  barrier,
  isDraining,
  baseScopePath,
  resolveBaseScopePath,
  authenticateRequest,
  applyHeaders,
}: HttpAdmissionOptions): void {
  const requestLeases = new WeakMap<FastifyRequest, ShutdownLease>();
  const handlerStarted = new WeakSet<FastifyRequest>();
  const closeReleaseHooked = new WeakSet<FastifyRequest>();
  const hijackedRequests = new WeakSet<FastifyRequest>();

  const attachReplyCloseRelease = (
    req: FastifyRequest,
    reply: FastifyReply,
    lease: ShutdownLease,
  ): void => {
    if (reply.raw.destroyed || reply.raw.closed || reply.raw.writableEnded) {
      lease.release();
      return;
    }
    if (closeReleaseHooked.has(req)) return;
    closeReleaseHooked.add(req);
    reply.raw.once('close', () => {
      lease.release();
    });
  };

  // Ensure async handlers that settle with `undefined` after a client abort (causing Fastify 5's
  // wrapThenable to skip `reply.send` / `onSend` / `onResponse`) still release their lease once
  // handler execution completes.
  app.addHook('onRoute', (routeOptions) => {
    if ((routeOptions as { websocket?: unknown }).websocket) return;
    const originalHandler = routeOptions.handler;
    routeOptions.handler = function wrappedShutdownAdmissionHandler(req, reply) {
      const result: unknown = originalHandler.call(this, req, reply);
      const lease = requestLeases.get(req);
      if (!lease || lease.kind === 'stream') return result;
      if (
        result !== reply &&
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        return Promise.resolve(result).finally(() => {
          if (
            !hijackedRequests.has(req) &&
            (req.raw.aborted || reply.raw.destroyed || reply.raw.closed)
          ) {
            queueMicrotask(() => {
              if (
                !hijackedRequests.has(req) &&
                (req.raw.aborted || reply.raw.destroyed || reply.raw.closed)
              ) {
                lease.release();
              }
            });
          }
        });
      }
      return result;
    };
  });

  // Drain any remaining finite work leases first inside `onClose` before any downstream
  // teardown hooks close projectors, routing stores, plugins, Broker, or databases.
  app.addHook('onClose', async () => {
    await barrier.drain();
  });

  app.addHook('onRequest', (req, reply, done) => {
    try {
      authenticateRequest(req);
      const originCheck = applyHeaders(req, reply);
      const pathname = req.url.split('?', 1)[0] ?? '/';

      if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
        if (!originCheck.allowed) {
          done(new PierError('origin_denied', '请求来源未在允许列表中。', 403));
          return;
        }
        if (
          originCheck.corsOrigin &&
          req.headers['access-control-request-private-network'] === 'true'
        ) {
          reply.header('Access-Control-Allow-Private-Network', 'true');
        }
        reply
          .header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
          .header(
            'Access-Control-Allow-Headers',
            'Authorization, Content-Type, If-Match, If-None-Match, Last-Event-ID, X-Request-Id',
          )
          .header('Access-Control-Max-Age', '600');
        reply.code(204).send();
        return;
      }

      if (isExemptHealthProbe(pathname)) {
        done();
        return;
      }

      const drainingNow = isDraining() || !barrier.isAdmitting();
      const parentLease = barrier.currentLease();
      if (drainingNow && !parentLease) {
        const retryAfterSec = barrier.getRetryAfterSeconds();
        const effectiveScopePath = resolveBaseScopePath ? resolveBaseScopePath(req) : baseScopePath;
        reply
          .header('Retry-After', String(retryAfterSec))
          .header('X-Pier-Maintenance', '1')
          .header('X-Pier-Lifecycle-State', 'draining');
        if (isAppShellNavigationRequest(req, pathname, effectiveScopePath)) {
          const page = buildDaemonMaintenanceHtml({
            basePath: effectiveScopePath,
            retryAfterSec,
          });
          reply
            .header('Content-Security-Policy', page.csp)
            .type('text/html; charset=utf-8')
            .code(503)
            .send(page.html);
          return;
        }
        done(buildMaintenanceRejectError(retryAfterSec));
        return;
      }

      const isStream = isLongLivedStreamRequest(req, pathname);
      const lease = barrier.tryAdmit({
        kind: isStream ? 'stream' : parentLease ? 'internal' : 'request',
        label: `${req.method} ${pathname}`,
        resource: classifyLeaseResource(pathname),
        allowInheritedWhenClosed: true,
      });
      if (!lease) {
        const retryAfterSec = barrier.getRetryAfterSeconds();
        reply
          .header('Retry-After', String(retryAfterSec))
          .header('X-Pier-Maintenance', '1')
          .header('X-Pier-Lifecycle-State', 'draining');
        done(buildMaintenanceRejectError(retryAfterSec));
        return;
      }

      requestLeases.set(req, lease);
      if (isStream) {
        const releaseStream = () => lease.release();
        if (req.raw.destroyed || reply.raw.destroyed || reply.raw.closed) {
          releaseStream();
        } else {
          req.raw.once('close', releaseStream);
          reply.raw.once('close', releaseStream);
        }
      } else {
        const originalHijack = reply.hijack.bind(reply);
        reply.hijack = () => {
          hijackedRequests.add(req);
          const hijacked = originalHijack();
          attachReplyCloseRelease(req, reply, lease);
          return hijacked;
        };
      }
      barrier.runWithLease(lease, done);
    } catch (error) {
      done(error instanceof Error ? error : new Error(String(error)));
    }
  });

  app.addHook('preValidation', (req, _reply, done) => {
    const lease = requestLeases.get(req);
    if (!lease) {
      done();
      return;
    }
    barrier.runWithLease(lease, done);
  });

  app.addHook('preHandler', (req, _reply, done) => {
    const lease = requestLeases.get(req);
    if (!lease) {
      done();
      return;
    }
    handlerStarted.add(req);
    barrier.runWithLease(lease, done);
  });

  app.addHook('onSend', (req, reply, payload, done) => {
    const lease = requestLeases.get(req);
    if (lease && lease.kind !== 'stream') {
      attachReplyCloseRelease(req, reply, lease);
    }
    done(null, payload);
  });

  app.addHook('onResponse', (req, _reply, done) => {
    requestLeases.get(req)?.release();
    done();
  });

  app.addHook('onRequestAbort', (req, done) => {
    const lease = requestLeases.get(req);
    if (lease && (lease.kind === 'stream' || !handlerStarted.has(req))) {
      lease.release();
    }
    done();
  });
}
