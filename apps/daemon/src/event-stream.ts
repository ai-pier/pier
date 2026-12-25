import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PierEvent } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { HubEventBus } from './storage/event-bus.ts';
import type { EventStoreInput } from './storage/event-types.ts';
import { createSafeCursorMap, isForbiddenReadCursorKey } from './storage/read-cursors.ts';
import { asEventStorage } from './storage/sqlite.ts';
import type { MaybePromise } from './storage/types.ts';

function waitForBusOrTimeout(
  eventBus: HubEventBus | undefined,
  sessionFilter: string | undefined,
  ms: number,
  signal: AbortSignal,
  hasPendingEphemeral?: () => boolean,
): Promise<void> {
  if (signal.aborted || hasPendingEphemeral?.()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    if (eventBus) {
      unsubscribe = eventBus.subscribe((message) => {
        if (message.type === 'catalog.changed' && !sessionFilter) {
          done();
        } else if (
          message.type === 'event.appended' &&
          (!sessionFilter || !message.sessionId || message.sessionId === sessionFilter)
        ) {
          done();
        } else if (
          message.type === 'session.read_cursors.updated' ||
          message.type === 'session.queue.changed'
        ) {
          done();
        }
      });
    }
    if (hasPendingEphemeral?.()) {
      done();
      return;
    }
    timer = setTimeout(done, ms);
    timer.unref?.();
  });
}

export function eventRoutes(
  api: FastifyInstance,
  storeInput: EventStoreInput,
  service: PierService,
  shutdown: AbortSignal,
  isAuthorized?: (req: FastifyRequest) => MaybePromise<boolean>,
  canReceiveEvent?: (req: FastifyRequest, sessionId: string, cwd: string) => MaybePromise<boolean>,
  canReceivePluginEvent?: (req: FastifyRequest, event: PierEvent) => MaybePromise<boolean>,
  eventBus?: HubEventBus,
  maintenanceListeners?: Set<(notice?: import('@ai-pier/core').DeviceMaintenance) => Promise<void>>,
  readMaintenance?: () => import('@ai-pier/core').DeviceMaintenance | undefined,
  readPrincipalId?: (req: FastifyRequest) => string | undefined,
) {
  const store = asEventStorage(storeInput);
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
      let cursor = since == null ? (await store.bounds()).last : Number(since);
      let directoryRevision = await store.directoryRevision();
      let lastHeartbeatAt = Date.now();
      let page = await store.replay(cursor, req.query.session);
      if (page.reset !== undefined) cursor = page.reset;
      await reply.sse.send({
        event: page.reset === undefined ? 'ready' : 'reset',
        id: String(cursor),
        data: { cursor, catalogRevision: directoryRevision },
      });
      const announce = async (notice?: import('@ai-pier/core').DeviceMaintenance) => {
        if (!signal.aborted && reply.sse.isConnected)
          await reply.sse.send({ event: 'maintenance', data: { notice: notice ?? null } });
      };
      maintenanceListeners?.add(announce);
      const MAX_EPHEMERAL_QUEUE = 64;
      const ephemeralQueue: Array<{ event: PierEvent; requiresSessionAuth: boolean }> = [];
      const unsubscribeEphemeral = eventBus?.subscribe((message) => {
        if (signal.aborted) return;
        if (message.type === 'session.read_cursors.updated') {
          const clientPrincipalId = readPrincipalId?.(req);
          if (!clientPrincipalId || clientPrincipalId !== message.principalId) return;
          const filteredCursors = createSafeCursorMap();
          if (req.query.session) {
            if (
              !isForbiddenReadCursorKey(req.query.session) &&
              Object.hasOwn(message.cursors, req.query.session)
            ) {
              const match = message.cursors[req.query.session];
              if (match) filteredCursors[req.query.session] = match;
            }
          } else {
            for (const [sid, readAt] of Object.entries(message.cursors)) {
              if (!isForbiddenReadCursorKey(sid)) {
                filteredCursors[sid] = readAt;
              }
            }
          }
          const sessionIds = Object.keys(filteredCursors);
          if (!sessionIds.length) return;
          if (ephemeralQueue.length >= MAX_EPHEMERAL_QUEUE) ephemeralQueue.shift();
          ephemeralQueue.push({
            requiresSessionAuth: false,
            event: {
              cursor: 0,
              type: 'session.read_cursors.updated',
              sessionId: sessionIds[0],
              agent: 'pier',
              source: 'snapshot',
              observedAt: new Date().toISOString(),
              payload: {
                principalId: message.principalId,
                cursors: filteredCursors,
              },
            },
          });
          return;
        }
        if (message.type === 'session.queue.changed') {
          if (req.query.session && req.query.session !== message.sessionId) return;
          if (ephemeralQueue.length >= MAX_EPHEMERAL_QUEUE) ephemeralQueue.shift();
          ephemeralQueue.push({
            requiresSessionAuth: true,
            event: {
              cursor: 0,
              type: 'session.queue.changed',
              sessionId: message.sessionId,
              agent: 'pier',
              source: 'snapshot',
              observedAt: new Date().toISOString(),
              payload: {
                queuedCount: message.queuedCount,
              },
            },
          });
        }
      });
      try {
        const current = readMaintenance?.();
        if (current) await announce(current);
        while (!signal.aborted && reply.sse.isConnected) {
          if (isAuthorized && !(await isAuthorized(req))) break;
          // Named liveness frames are observable through the supported EventSource API;
          // transport comments alone cannot establish browser-side connection health.
          if (Date.now() - lastHeartbeatAt >= 15_000) {
            await reply.sse.send({ event: 'heartbeat', data: {} });
            lastHeartbeatAt = Date.now();
          }
          if (!req.query.session) {
            const revision = await store.directoryRevision();
            if (revision !== directoryRevision) {
              directoryRevision = revision;
              await reply.sse.send({ event: 'catalog', data: { revision } });
            }
          }
          await service.refreshOwnershipLedger();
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
          while (ephemeralQueue.length > 0 && !signal.aborted && reply.sse.isConnected) {
            const item = ephemeralQueue.shift()!;
            if (item.requiresSessionAuth && canReceiveEvent) {
              if (!(await canReceiveEvent(req, item.event.sessionId, ''))) continue;
            }
            // Intentionally omit SSE `id` so ephemeral bus frames never overwrite Last-Event-ID.
            await reply.sse.send({ event: 'pier', data: item.event });
          }
          // Wake immediately via HubEventBus (in-process or PG LISTEN/NOTIFY) with short poll backstop.
          if (page.rows.length < 128) {
            await waitForBusOrTimeout(
              eventBus,
              req.query.session,
              100,
              signal,
              () => ephemeralQueue.length > 0,
            );
          }
          if (signal.aborted || !reply.sse.isConnected) break;
          page = await store.replay(cursor, req.query.session);
          if (page.reset !== undefined) {
            cursor = page.reset;
            directoryRevision = await store.directoryRevision();
            await reply.sse.send({
              event: 'reset',
              id: String(cursor),
              data: { cursor, catalogRevision: directoryRevision },
            });
          }
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        unsubscribeEphemeral?.();
        maintenanceListeners?.delete(announce);
      }
    },
  );
}
