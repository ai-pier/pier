import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PierEvent } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { buildSseCatalogPatch } from './event-stream-catalog.ts';
import { lookupCatalogProjectionDeps } from './catalog-change-projector.ts';
import {
  mergeMonotonicReadCursors,
  readAdminPermissionDefaultRevision,
  resolveIsAdminRequest,
  SseControlEventQueue,
} from './delta-stream/sse-control-events.ts';
import type { DeviceHub } from './device-hub.ts';
import type { WorkspacePermissionSettings } from './permission-defaults.ts';
import {
  lookupSessionSummaryProjector,
  type SessionSummaryProjector,
} from './server/session-summary-projector.ts';
import {
  DEFAULT_SSE_DURABLE_SLICE_MS,
  SseConnectionWriter,
  type SseDisconnectReason,
} from './event-stream-writer.ts';
import type { HubEventBus } from './storage/event-bus.ts';
import type { EventStoreInput } from './storage/event-types.ts';
import { asEventStorage } from './storage/sqlite.ts';
import type { JournalStorage, MaybePromise } from './storage/types.ts';

export { mergeMonotonicReadCursors };

const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
const DEFAULT_SSE_POLL_BACKSTOP_MS = 5_000;
const MAX_EPHEMERAL_QUEUE = 128;

export interface EventStreamOptions {
  /** Fallback poll interval in milliseconds when no event-driven wake arrives (default 5000ms). */
  pollMs?: number;
  /** Heartbeat liveness frame interval in milliseconds (default 15000ms). */
  heartbeatMs?: number;
  /** Maximum time a single SSE frame write may block before disconnecting a slow consumer. */
  slowConsumerTimeoutMs?: number;
  /** Maximum queued bytes on the response socket before tripping backpressure disconnect. */
  maxWritableBytes?: number;
  /** Optional hook invoked when a stream closes with a classified disconnect reason. */
  onDisconnectReason?: (reason: SseDisconnectReason) => void;
  /** Optional explicit catalog projection dependencies (falls back to store-bound server dependencies). */
  hub?: DeviceHub;
  journal?: JournalStorage;
  sessionSummaryProjector?: SessionSummaryProjector;
  /** Optional explicit permission-default settings store & admin predicate (falls back to store-bound server deps). */
  workspacePermissionSettings?: WorkspacePermissionSettings;
  isAdminRequest?: (req: FastifyRequest) => boolean;
  /** Optional resolver returning the authenticated web_session ID bound to this SSE request. */
  readWebSessionId?: (req: FastifyRequest) => string | undefined;
  /** Optional session-group event authorization check (defaults to `canReceiveEvent`). */
  canReceiveGroupEvent?: (req: FastifyRequest, sessionId: string) => MaybePromise<boolean>;
}

interface EphemeralItem {
  event: PierEvent;
  requiresSessionAuth: boolean;
  groupAuthScope?: {
    readonly groupId: string;
    readonly activeSessionId: string;
    readonly memberSessionIds: readonly string[];
  };
}

function enqueueEphemeralItem(queue: EphemeralItem[], next: EphemeralItem): void {
  if (queue.length >= MAX_EPHEMERAL_QUEUE) {
    queue.shift();
  }
  queue.push(next);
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
  options?: EventStreamOptions,
  readAttentionDismissalState?: (
    principalId: string,
  ) => MaybePromise<{ dismissals: Record<string, string>; revision: number }>,
) {
  const store = asEventStorage(storeInput);
  const pollBackstopMs = Math.max(25, Math.trunc(options?.pollMs ?? DEFAULT_SSE_POLL_BACKSTOP_MS));
  const heartbeatMs = Math.max(100, Math.trunc(options?.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS));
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
      const signal = AbortSignal.any([closed.signal, shutdown]);
      const sessionFilter = req.query.session;
      const webSessionId = options?.readWebSessionId?.(req);
      let disconnectReasonReported = false;
      const reportDisconnectReason = (reason: SseDisconnectReason) => {
        if (disconnectReasonReported) return;
        disconnectReasonReported = true;
        options?.onDisconnectReason?.(reason);
      };

      let storeDirty = false;
      let directoryDirty = false;
      let wakeResolver: (() => void) | undefined;
      const wake = () => {
        const resolve = wakeResolver;
        if (resolve) {
          wakeResolver = undefined;
          resolve();
        }
      };

      // Dedicated coalescing queues for read cursors, attention, permission-default, and device status.
      const ephemeralQueue: EphemeralItem[] = [];
      const controlQueue = new SseControlEventQueue();
      const isAdmin = () => resolveIsAdminRequest(store, options, readPrincipalId, req);

      const hasPendingEphemeral = () => ephemeralQueue.length > 0 || controlQueue.hasPending();

      const writer = new SseConnectionWriter({
        reply,
        signal,
        log: req.log,
        heartbeatMs,
        slowConsumerTimeoutMs: options?.slowConsumerTimeoutMs,
        maxWritableBytes: options?.maxWritableBytes,
        onDisconnect: (reason) => {
          reportDisconnectReason(reason);
          onDisconnect();
        },
      });
      const announce = async (notice?: import('@ai-pier/core').DeviceMaintenance) => {
        if (!signal.aborted && reply.sse.isConnected) {
          await writer.send({ event: 'maintenance', data: { notice: notice ?? null } });
        }
      };

      // Persistent event-driven wake subscriptions (in-process EventStore + cross-instance HubEventBus)
      // eliminate per-connection 100ms idle DB polling while keeping delivery latency sub-millisecond.
      const unsubscribeStore = store.subscribe(({ event }) => {
        if (signal.aborted) return;
        if (!sessionFilter || !event.sessionId || event.sessionId === sessionFilter) {
          storeDirty = true;
          wake();
        }
      });
      const unsubscribeDirectory = store.subscribeDirectoryChanges?.(() => {
        if (signal.aborted || sessionFilter) return;
        directoryDirty = true;
        wake();
      });
      const unsubscribeBus = eventBus?.subscribe((message) => {
        if (signal.aborted) return;
        if (message.type === 'web_session.revoked') {
          if (webSessionId && message.sessionId === webSessionId) {
            reportDisconnectReason('unauthorized');
            onDisconnect();
            try {
              reply.raw.end();
              if (!reply.raw.destroyed) reply.raw.destroy();
            } catch (err) {
              req.log.debug?.({ err }, 'pier.sse.revoked_close_ignored');
            }
          }
          return;
        }
        if (message.type === 'catalog.changed') {
          if (!sessionFilter) {
            directoryDirty = true;
            wake();
          }
          return;
        }
        if (message.type === 'event.appended') {
          if (!sessionFilter || !message.sessionId || message.sessionId === sessionFilter) {
            storeDirty = true;
            wake();
          }
          return;
        }
        if (message.type === 'session.read_cursors.updated') {
          const clientPrincipalId = readPrincipalId?.(req);
          if (!clientPrincipalId || clientPrincipalId !== message.principalId) return;
          if (controlQueue.recordReadCursors(message.principalId, message.cursors, sessionFilter)) {
            wake();
          }
          return;
        }
        if (message.type === 'attention.changed') {
          const clientPrincipalId = readPrincipalId?.(req);
          const targetScope = message.scope ?? 'admin';
          if (!clientPrincipalId || clientPrincipalId !== targetScope) return;
          if (
            sessionFilter &&
            message.sessionIds &&
            message.sessionIds.length > 0 &&
            !message.sessionIds.includes(sessionFilter)
          ) {
            return;
          }
          controlQueue.recordAttentionChange(clientPrincipalId, message.sessionIds, message.action);
          wake();
          return;
        }
        if (message.type === 'workspace.permission-default.changed') {
          if (sessionFilter || !isAdmin()) return;
          if (
            controlQueue.recordPermissionDefault({
              revision: message.revision,
              defaultDispatchPermissionMode: message.defaultDispatchPermissionMode,
            })
          ) {
            wake();
          }
          return;
        }
        if (message.type === 'device.status') {
          if (sessionFilter) return;
          const allowed =
            isAdmin() || (Boolean(message.ownerId) && readPrincipalId?.(req) === message.ownerId);
          if (!allowed) return;
          controlQueue.recordDeviceStatus({
            deviceId: message.deviceId,
            online: message.online,
          });
          wake();
          return;
        }
        if (message.type === 'session.queue.changed') {
          if (sessionFilter && sessionFilter !== message.sessionId) return;
          enqueueEphemeralItem(ephemeralQueue, {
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
          wake();
          return;
        }
        if (message.type === 'session_group.updated') {
          const authorizedSessionIds = message.authorizedSessionIds.length
            ? message.authorizedSessionIds
            : [message.activeSessionId];
          if (
            sessionFilter &&
            sessionFilter !== message.activeSessionId &&
            sessionFilter !== `group:${message.groupId}` &&
            !authorizedSessionIds.includes(sessionFilter)
          ) {
            return;
          }
          enqueueEphemeralItem(ephemeralQueue, {
            requiresSessionAuth: true,
            groupAuthScope: {
              groupId: message.groupId,
              activeSessionId: message.activeSessionId,
              memberSessionIds: authorizedSessionIds,
            },
            event: {
              cursor: 0,
              type: 'session_group.updated',
              sessionId: message.activeSessionId,
              agent: 'pier',
              source: 'snapshot',
              observedAt: new Date().toISOString(),
              payload: {
                groupId: message.groupId,
                activeSessionId: message.activeSessionId,
                revision: message.revision,
              },
            },
          });
          wake();
          return;
        }
        if (message.type === 'session_group.deleted') {
          const previousMemberSessionIds = message.previousMemberSessionIds.length
            ? message.previousMemberSessionIds
            : message.previousActiveSessionId
              ? [message.previousActiveSessionId]
              : [];
          if (
            sessionFilter &&
            sessionFilter !== message.previousActiveSessionId &&
            sessionFilter !== `group:${message.groupId}` &&
            !previousMemberSessionIds.includes(sessionFilter)
          ) {
            return;
          }
          enqueueEphemeralItem(ephemeralQueue, {
            requiresSessionAuth: true,
            groupAuthScope: {
              groupId: message.groupId,
              activeSessionId: message.previousActiveSessionId,
              memberSessionIds: previousMemberSessionIds,
            },
            event: {
              cursor: 0,
              type: 'session_group.deleted',
              sessionId: '',
              agent: 'pier',
              source: 'snapshot',
              observedAt: new Date().toISOString(),
              payload: {
                groupId: message.groupId,
              },
            },
          });
          wake();
        }
      });
      maintenanceListeners?.add(announce);

      // Idempotent synchronous teardown bound to socket close, SSE close, abort, and finally
      // so an unresolved backpressured `reply.sse.send()` destroyed mid-flight can NEVER leak
      // any of the 4 listener registrations (P2-3).
      let cleanedUp = false;
      const onDisconnect = () => {
        if (!closed.signal.aborted) closed.abort();
        cleanup();
      };
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        signal.removeEventListener('abort', onDisconnect);
        req.raw.off('close', onDisconnect);
        req.raw.off('aborted', onDisconnect);
        reply.raw.off('close', onDisconnect);
        unsubscribeStore();
        unsubscribeDirectory?.();
        unsubscribeBus?.();
        maintenanceListeners?.delete(announce);
        ephemeralQueue.length = 0;
        controlQueue.clear();
        wake();
      };

      reply.sse.onClose(onDisconnect);
      signal.addEventListener('abort', onDisconnect, { once: true });
      req.raw.once('close', onDisconnect);
      req.raw.once('aborted', onDisconnect);
      reply.raw.once('close', onDisconnect);
      if (signal.aborted || req.raw.destroyed || reply.raw.destroyed) {
        onDisconnect();
        return;
      }

      const waitForWake = (timeoutMs: number): Promise<'woken' | 'timeout'> => {
        if (signal.aborted || storeDirty || directoryDirty || hasPendingEphemeral()) {
          return Promise.resolve('woken');
        }
        return new Promise<'woken' | 'timeout'>((resolve) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (reason: 'woken' | 'timeout') => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (wakeResolver === onWake) wakeResolver = undefined;
            signal.removeEventListener('abort', onWake);
            resolve(reason);
          };
          const onWake = () => finish('woken');
          wakeResolver = onWake;
          signal.addEventListener('abort', onWake, { once: true });
          timer = setTimeout(() => finish('timeout'), timeoutMs);
          timer.unref?.();
        });
      };

      try {
        let cursor = since == null ? (await store.bounds()).last : Number(since);
        let directoryRevision = await store.directoryRevision();
        let page = await store.replay(cursor, sessionFilter);
        if (page.reset !== undefined) cursor = page.reset;
        const permissionDefaultRevision = !sessionFilter
          ? await readAdminPermissionDefaultRevision(store, options, isAdmin())
          : undefined;
        if (signal.aborted || !reply.sse.isConnected) return;
        if (isAuthorized && !(await isAuthorized(req))) {
          reportDisconnectReason('unauthorized');
          return;
        }
        const sentReady = await writer.send({
          event: page.reset === undefined ? 'ready' : 'reset',
          id: String(cursor),
          data: {
            cursor,
            catalogRevision: directoryRevision,
            ...(permissionDefaultRevision !== undefined ? { permissionDefaultRevision } : {}),
          },
        });
        if (!sentReady) return;
        const current = readMaintenance?.();
        if (current) await announce(current);

        while (!signal.aborted && reply.sse.isConnected) {
          if (isAuthorized && !(await isAuthorized(req))) {
            reportDisconnectReason('unauthorized');
            break;
          }
          // Named liveness frames are observable through the supported EventSource API;
          // transport comments alone cannot establish browser-side connection health.
          if (!(await writer.sendHeartbeatIfDue())) break;
          if (!sessionFilter && directoryDirty) {
            directoryDirty = false;
            const revision = await store.directoryRevision();
            if (revision !== directoryRevision) {
              const previousRevision = directoryRevision;
              const boundProjection = lookupCatalogProjectionDeps(store);
              const resolvedProjector =
                options?.sessionSummaryProjector ??
                boundProjection?.sessionSummaryProjector ??
                lookupSessionSummaryProjector(store);
              const patch = await buildSseCatalogPatch({
                store,
                service,
                req,
                fromRevision: previousRevision,
                toRevision: revision,
                canReceiveEvent,
                principalId: readPrincipalId?.(req),
                hub: options?.hub ?? boundProjection?.hub,
                journal: options?.journal ?? boundProjection?.journal,
                sessionSummaryProjector: resolvedProjector,
              });
              if (patch) {
                if (!(await writer.send({ event: 'catalog.patch', data: patch }))) break;
                directoryRevision = patch.revision;
                if (patch.revision < revision) {
                  directoryDirty = true;
                }
              } else {
                directoryRevision = revision;
                if (!(await writer.send({ event: 'catalog', data: { revision } }))) break;
              }
            }
          }
          if (page.rows.length > 0) {
            await service.refreshOwnershipLedger();
            let sliceStart = Date.now();
            for (const { cwd, event } of page.rows) {
              if (signal.aborted || !reply.sse.isConnected) break;
              // Protect the 15s heartbeat from being starved by large durable event bursts.
              if (Date.now() - sliceStart >= DEFAULT_SSE_DURABLE_SLICE_MS) {
                if (!(await writer.sendHeartbeatIfDue())) break;
                sliceStart = Date.now();
              }
              cursor = event.cursor;
              if (event.source === 'plugin') {
                if (canReceivePluginEvent && !(await canReceivePluginEvent(req, event))) continue;
                if (!(await writer.send({ id: String(cursor), event: 'plugin', data: event }))) {
                  break;
                }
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
                      service as {
                        visibleRecordAsync: (id: string, cwd: string) => Promise<boolean>;
                      }
                    ).visibleRecordAsync(event.sessionId, cwd)
                  : service.visibleRecord(event.sessionId, cwd));
              if (visible) {
                if (!(await writer.send({ id: String(cursor), event: 'pier', data: event }))) break;
              }
            }
          }
          if (
            !(await controlQueue.flush({
              writer,
              isAdmin,
              signal,
              isConnected: () => reply.sse.isConnected,
              readAttentionDismissalState,
            }))
          ) {
            break;
          }
          while (ephemeralQueue.length > 0 && !signal.aborted && reply.sse.isConnected) {
            const item = ephemeralQueue.shift()!;
            if (item.groupAuthScope) {
              if (readPrincipalId && !readPrincipalId(req)) continue;
              if (!isAdmin()) {
                const groupAuth = options?.canReceiveGroupEvent;
                if (!groupAuth && !canReceiveEvent) continue;
                const targetAuthSessionId = item.groupAuthScope.activeSessionId;
                if (!targetAuthSessionId) continue;
                const allowed = groupAuth
                  ? await groupAuth(req, targetAuthSessionId)
                  : await canReceiveEvent!(req, targetAuthSessionId, '');
                if (!allowed) {
                  continue;
                }
              }
            } else if (item.requiresSessionAuth && canReceiveEvent) {
              if (!(await canReceiveEvent(req, item.event.sessionId, ''))) continue;
            }
            if (!(await writer.send({ event: 'pier', data: item.event }))) break;
          }

          let shouldReplay = page.rows.length >= 128;
          if (!shouldReplay) {
            const untilHeartbeat = writer.msUntilNextHeartbeat();
            const waitMs = Math.min(pollBackstopMs, untilHeartbeat);
            const reason = await waitForWake(waitMs);
            if (signal.aborted || !reply.sse.isConnected) break;
            if (reason === 'timeout') {
              // Periodic backstop check (default every 5s) catches out-of-process DB writes.
              shouldReplay = true;
              if (!sessionFilter) directoryDirty = true;
            } else if (storeDirty) {
              shouldReplay = true;
            }
          }

          if (shouldReplay) {
            storeDirty = false;
            page = await store.replay(cursor, sessionFilter);
            if (page.reset !== undefined) {
              cursor = page.reset;
              directoryRevision = await store.directoryRevision();
              const resetPermissionRev = !sessionFilter
                ? await readAdminPermissionDefaultRevision(store, options, isAdmin())
                : undefined;
              if (
                !(await writer.send({
                  event: 'reset',
                  id: String(cursor),
                  data: {
                    cursor,
                    catalogRevision: directoryRevision,
                    ...(resetPermissionRev !== undefined
                      ? { permissionDefaultRevision: resetPermissionRev }
                      : {}),
                  },
                }))
              ) {
                break;
              }
            }
          } else {
            page = { head: cursor, rows: [] };
          }
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        if (!writer.reason) {
          reportDisconnectReason(shutdown.aborted ? 'server_shutdown' : 'client_closed');
        }
        cleanup();
      }
    },
  );
}
