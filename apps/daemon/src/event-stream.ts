import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PierEvent } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { EventStore } from './event-store.ts';

import type { MaybePromise } from './storage/types.ts';

export function eventRoutes(
  api: FastifyInstance,
  store: EventStore,
  service: PierService,
  shutdown: AbortSignal,
  isAuthorized?: (req: FastifyRequest) => MaybePromise<boolean>,
  canReceiveEvent?: (req: FastifyRequest, sessionId: string, cwd: string) => MaybePromise<boolean>,
  canReceivePluginEvent?: (req: FastifyRequest, event: PierEvent) => MaybePromise<boolean>,
) {
  api.get<{ Querystring: { after?: string; session?: string } }>(
    '/events',
    {
      sse: true,
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            after: { type: 'string', pattern: '^[0-9]{1,15}$' },
            session: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!reply.sse)
        return reply.code(406).send({
          error: { code: 'accept_event_stream', message: '请使用 text/event-stream 订阅' },
        });
      const since = reply.sse.lastEventId ?? req.query.after;
      if (since != null && !/^[0-9]{1,15}$/.test(since))
        return reply.code(400).send({ error: { code: 'invalid_cursor', message: '事件游标无效' } });
      const closed = new AbortController();
      reply.sse.onClose(() => closed.abort());
      const signal = AbortSignal.any([closed.signal, shutdown]);
      let cursor = since == null ? store.bounds().last : Number(since);
      let directoryRevision = store.directoryRevision();
      let page = store.replay(cursor, req.query.session);
      if (page.reset !== undefined) cursor = page.reset;
      await reply.sse.send({
        event: page.reset === undefined ? 'ready' : 'reset',
        id: String(cursor),
        data: { cursor },
      });
      try {
        while (!signal.aborted && reply.sse.isConnected) {
          if (isAuthorized && !(await isAuthorized(req))) break;
          if (!req.query.session) {
            const revision = store.directoryRevision();
            if (revision !== directoryRevision) {
              directoryRevision = revision;
              await reply.sse.send({ event: 'catalog', data: { revision } });
            }
          }
          for (const { cwd, event } of page.rows) {
            cursor = event.cursor;
            if (event.source === 'plugin') {
              if (canReceivePluginEvent && !(await canReceivePluginEvent(req, event))) continue;
              await reply.sse.send({ id: String(cursor), event: 'plugin', data: event });
              continue;
            }
            if (canReceiveEvent && !(await canReceiveEvent(req, event.sessionId, cwd))) continue;
            const visible =
              (event.type === 'session.removed' && event.sessionId.startsWith('device.')) ||
              ('visibleRecordAsync' in service &&
              typeof (
                service as { visibleRecordAsync?: (id: string, cwd: string) => Promise<boolean> }
              ).visibleRecordAsync === 'function'
                ? await (
                    service as { visibleRecordAsync: (id: string, cwd: string) => Promise<boolean> }
                  ).visibleRecordAsync(event.sessionId, cwd)
                : service.visibleRecord(event.sessionId, cwd));
            if (visible) await reply.sse.send({ id: String(cursor), event: 'pier', data: event });
          }
          // SQLite is shared across daemon processes, so poll the durable cursor;
          // a short interval also lets brief native token bursts reach readers.
          if (page.rows.length < 128) await delay(100, undefined, { signal });
          if (signal.aborted || !reply.sse.isConnected) break;
          page = store.replay(cursor, req.query.session);
          if (page.reset !== undefined) {
            cursor = page.reset;
            await reply.sse.send({ event: 'reset', id: String(cursor), data: { cursor } });
          }
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    },
  );
}
