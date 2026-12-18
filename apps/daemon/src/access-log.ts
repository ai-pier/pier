import type { FastifyInstance } from 'fastify';

/**
 * Routing-only request view for access logs. The query string can carry a
 * user's topic, so it is stripped before logging.
 */
export function compactRequest(req: {
  method?: string;
  url?: string;
  host?: string;
  ip?: string;
}): { method?: string; url?: string; host?: string; remoteAddress?: string } {
  return {
    method: req.method,
    url: req.url?.split('?', 1)[0],
    host: req.host,
    remoteAddress: req.ip,
  };
}

/**
 * Replace Fastify's default "incoming request" + "request completed" pair with
 * a single combined access line. The per-request start timestamp is held in a
 * WeakMap so it is collected with the request object.
 */
export function installAccessLogging(app: FastifyInstance): void {
  const startedAt = new WeakMap<object, number>();
  app.addHook('onRequest', (request, _reply, done) => {
    startedAt.set(request, performance.now());
    done();
  });
  app.addHook('onResponse', (request, reply, done) => {
    const started = startedAt.get(request) ?? performance.now();
    startedAt.delete(request);
    app.log.info(
      {
        reqId: request.id,
        req: compactRequest(request),
        res: { statusCode: reply.statusCode },
        responseTime: performance.now() - started,
      },
      'request completed',
    );
    done();
  });
}
