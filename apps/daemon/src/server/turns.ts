import { answerNativeQuestion, parseQuestionSubmission } from '../questions.ts';
import {
  PierError,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  summarizeInputBinding,
  type Activity,
  type PierEvent,
  type SessionWaitResult,
  type SessionWaitUntil,
} from '@ai-pier/core';
import { resolveJournalInputBindings } from '../storage/input-binding/index.ts';
import { parseRemote } from '../device-hub.ts';
import { FederatedService } from '../federated-service.ts';
import { params, sessionWaitSchema } from './schemas.ts';
import { SessionPermissionModeQueue } from './permission-mode-queue.ts';
import { resolvePreClaimOwner } from './pre-claim-inflight.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';
export function registerTurnRoutes(
  api: FastifyInstance,
  {
    service,
    hub,
    journal,
    events,
    eventBus,
    shutdown,
    readRecordedOperation,
    shareGrants,
    principals,
    webSessionIds,
    authorizePrincipalSession,
  }: ServerContext,
) {
  const permissionModeQueue = new SessionPermissionModeQueue(
    journal.withSessionPermissionLock
      ? (sessionId, task) => journal.withSessionPermissionLock!(sessionId, task)
      : undefined,
  );
  api.post<{ Params: { id: string }; Body: { turnId: string; requestId: string } }>(
    '/sessions/:id/interrupt',
    {
      schema: {
        params,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['turnId', 'requestId'],
          properties: {
            turnId: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
            requestId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req) => {
      const { turnId, requestId } = req.body;
      if (service instanceof FederatedService && parseRemote(req.params.id))
        return service.dispatchRemote(req.params.id, 'interrupt', requestId, { turnId });
      if (await hub?.store.operationRoute(requestId))
        throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
      const { cwd, deliver } = await service.prepareInterrupt(req.params.id, turnId);
      const receipt = await journal.dispatch(req.params.id, turnId, requestId, deliver, {
        cwd,
        kind: 'interrupt',
      });
      req.log.info(
        { session: req.params.id, operationId: requestId, nativeTurn: turnId },
        'pier.interrupt.acknowledged',
      );
      return receipt;
    },
  );
  api.post<{ Params: { id: string } }>(
    '/sessions/:id/questions/answer',
    { schema: { params }, bodyLimit: 1024 * 1024 },
    async (req) => {
      const { requestId, ...response } = parseQuestionSubmission(req.body);
      const { id } = req.params;
      if (service instanceof FederatedService && parseRemote(id))
        return service.dispatchRemote(id, 'question', requestId, response);
      if (await hub?.store.operationRoute(requestId))
        throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
      return answerNativeQuestion(service, journal, id, requestId, response);
    },
  );
  // Inspection is an explicit join to the original owner and may subscribe this client.
  api.post<{ Params: { id: string } }>(
    '/sessions/:id/approvals/inspect',
    { schema: { params } },
    async (req) => service.inspectApprovals(req.params.id),
  );
  api.post<{
    Params: { id: string };
    Body: { key: string; decision: 'accept' | 'always' | 'decline'; requestId: string };
  }>(
    '/sessions/:id/approvals/decision',
    {
      schema: {
        params,
        body: {
          type: 'object',
          required: ['key', 'decision', 'requestId'],
          additionalProperties: false,
          properties: {
            key: { type: 'string', minLength: 1, maxLength: 4096 },
            decision: { enum: ['accept', 'always', 'decline'] },
            requestId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req) => {
      const { key, decision, requestId } = req.body;
      const lock = await journal.sessionPermissionLock(req.params.id);
      if (lock && isReadOnlyPermissionMode(lock.maxPermissionMode) && decision !== 'decline') {
        throw new PierError(
          'permission_locked',
          '该会话已锁定为只读权限上限，禁止批准提权或写入操作。',
          403,
        );
      }
      if (service instanceof FederatedService && parseRemote(req.params.id)) {
        await service.dispatchRemote(req.params.id, 'approval', requestId, { key, decision });
        return { ok: true };
      }
      if (await hub?.store.operationRoute(requestId))
        throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
      const { cwd, deliver } = await service.prepareDecision(req.params.id, key, decision);
      await journal.dispatch(req.params.id, JSON.stringify([key, decision]), requestId, deliver, {
        cwd,
        kind: 'approval',
      });
      req.log.info(
        { session: req.params.id, operationId: requestId, decision },
        'pier.approval.returned',
      );
      return { ok: true };
    },
  );
  // Live permission-tier switch while a native approval wait is blocking the
  // composer. The adapter applies the source's real session mode protocol.
  api.post<{ Params: { id: string }; Body: { mode: string; expectedRevision?: number } }>(
    '/sessions/:id/permission-mode',
    {
      schema: {
        params,
        body: {
          type: 'object',
          required: ['mode'],
          additionalProperties: false,
          properties: {
            mode: { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' },
            expectedRevision: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (req, reply) => {
      const { mode, expectedRevision: requestedRevision } = req.body;
      const sessionId = req.params.id;
      const abortController = new AbortController();
      const abortRequest = () => {
        if (!abortController.signal.aborted) abortController.abort();
      };
      const onReplyClose = () => {
        if (!reply.raw.writableEnded) abortRequest();
      };
      if (shutdown.signal.aborted || reply.raw.destroyed) {
        abortRequest();
      }
      shutdown.signal.addEventListener('abort', abortRequest, { once: true });
      reply.raw.once('close', onReplyClose);
      const assertRequestActive = () => {
        if (abortController.signal.aborted || shutdown.signal.aborted || reply.raw.destroyed) {
          throw new PierError(
            'permission_conflict',
            '权限切换请求已取消或连接已断开，请刷新后重试。',
            409,
          );
        }
      };
      try {
        const result = await permissionModeQueue.run(sessionId, async (queueCtx) => {
          assertRequestActive();
          const expectedPref = await journal.sessionPermissionPreference(sessionId);
          if (requestedRevision !== undefined && expectedPref.revision !== requestedRevision) {
            req.log.warn(
              {
                session: sessionId,
                requestedMode: mode,
                expectedRevision: requestedRevision,
                currentRevision: expectedPref.revision,
              },
              'pier.permission_mode.revision_conflict',
            );
            throw new PierError(
              'permission_conflict',
              '该会话的权限模式已被其他请求更新，请刷新后重试。',
              409,
            );
          }
          const assertLockAndCeilingBeforeApply = async () => {
            assertRequestActive();
            await queueCtx.assertLockHeld();
            const livePref = await journal.sessionPermissionPreference(sessionId);
            if (livePref.revision !== expectedPref.revision) {
              req.log.warn(
                {
                  session: sessionId,
                  requestedMode: mode,
                  expectedRevision: expectedPref.revision,
                  currentRevision: livePref.revision,
                },
                'pier.permission_mode.revision_conflict',
              );
              throw new PierError(
                'permission_conflict',
                '该会话的权限模式已被其他请求更新，请刷新后重试。',
                409,
              );
            }
            const liveLock = await journal.sessionPermissionLock(sessionId);
            if (liveLock && !isPermissionModeWithinCeiling(mode, liveLock.maxPermissionMode)) {
              throw new PierError(
                'permission_locked',
                '该会话已锁定权限上限，不能切换到更高权限模式。',
                403,
              );
            }
            assertRequestActive();
          };
          await assertLockAndCeilingBeforeApply();
          const applied = await service.setSessionPermissionMode(sessionId, mode, {
            signal: abortController.signal,
            beforeApply: assertLockAndCeilingBeforeApply,
          });
          const postLock = await journal.sessionPermissionLock(sessionId);
          if (
            postLock &&
            !isPermissionModeWithinCeiling(applied.permissionMode, postLock.maxPermissionMode)
          ) {
            throw new PierError(
              'permission_locked',
              '该会话已锁定权限上限，不能切换到更高权限模式。',
              403,
            );
          }
          const persisted = await journal.rememberSessionPermissionMode(
            sessionId,
            applied.permissionMode,
            { expectedRevision: expectedPref.revision },
          );
          if (!persisted) {
            const conflictLock = await journal.sessionPermissionLock(sessionId);
            if (
              conflictLock &&
              !isPermissionModeWithinCeiling(applied.permissionMode, conflictLock.maxPermissionMode)
            ) {
              throw new PierError(
                'permission_locked',
                '该会话已锁定权限上限，不能切换到更高权限模式。',
                403,
              );
            }
            req.log.warn(
              {
                session: sessionId,
                appliedMode: applied.permissionMode,
                expectedRevision: expectedPref.revision,
              },
              'pier.permission_mode.revision_conflict',
            );
            throw new PierError(
              'permission_conflict',
              '该会话的权限模式已被其他请求更新，请刷新后重试。',
              409,
            );
          }
          return applied;
        });
        try {
          await events.publishHints(new Map([[sessionId, 'session']]));
        } catch (err) {
          req.log.warn(
            {
              session: sessionId,
              code: err instanceof PierError ? err.code : 'hint_publish_failed',
            },
            'pier.permission_mode.hint_failed',
          );
        }
        return result;
      } finally {
        shutdown.signal.removeEventListener('abort', abortRequest);
        reply.raw.removeListener('close', onReplyClose);
      }
    },
  );
  function matchesWaitEvent(until: SessionWaitUntil, event: PierEvent): string | undefined {
    if (until === 'any_change') return event.type;
    if (until === 'approval') {
      if (event.type === 'session.activity' && event.activity?.state === 'waiting-approval') {
        return 'activity:waiting-approval';
      }
      return undefined;
    }
    if (
      event.type === 'turn.completed' ||
      event.type === 'turn.failed' ||
      event.type === 'turn.interrupted'
    ) {
      return event.type;
    }
    if (event.type === 'session.activity' && event.activity) {
      if (until === 'idle' && event.activity.state === 'idle') return 'activity:idle';
      if (
        until === 'turn_end' &&
        (event.activity.state === 'idle' ||
          event.activity.state === 'waiting-approval' ||
          event.activity.state === 'waiting-input')
      ) {
        return 'activity:' + event.activity.state;
      }
    }
    return undefined;
  }

  function activityAfterEvent(event: PierEvent, fallback: Activity): Activity {
    if (event.activity) return event.activity;
    if (
      event.type === 'turn.completed' ||
      event.type === 'turn.failed' ||
      event.type === 'turn.interrupted'
    ) {
      return { state: 'idle' };
    }
    return fallback;
  }

  api.post<{
    Params: { id: string };
    Body: { until?: SessionWaitUntil; afterCursor?: number; timeoutSeconds?: number };
  }>(
    '/sessions/:id/wait',
    {
      bodyLimit: 4096,
      schema: { params, body: sessionWaitSchema },
    },
    async (req, reply): Promise<SessionWaitResult> => {
      const sessionId = req.params.id;
      const until: SessionWaitUntil = req.body?.until ?? 'turn_end';
      const timeoutSeconds = req.body?.timeoutSeconds ?? 30;
      const startCursor = (await events.bounds()).last;
      const detail = await service.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' });
      let activity: Activity = detail.session.activity;
      let seenCursor = req.body?.afterCursor ?? startCursor;

      const scanReplay = async (): Promise<SessionWaitResult | undefined> => {
        while (true) {
          const page = await events.replay(seenCursor, sessionId);
          if (page.reset !== undefined) {
            seenCursor = page.reset;
            return undefined;
          }
          for (const row of page.rows) {
            seenCursor = row.event.cursor;
            if (row.event.activity) activity = row.event.activity;
            const reason = matchesWaitEvent(until, row.event);
            if (reason) {
              return {
                sessionId,
                matched: true,
                timedOut: false,
                reason,
                activity: activityAfterEvent(row.event, activity),
                cursor: row.event.cursor,
              };
            }
          }
          if (page.rows.length < 128) return undefined;
        }
      };

      if (req.body?.afterCursor !== undefined) {
        const matched = await scanReplay();
        if (matched) return matched;
      }
      if (until === 'idle' && activity.state === 'idle') {
        return {
          sessionId,
          matched: true,
          timedOut: false,
          reason: 'already_idle',
          activity,
          cursor: (await events.bounds()).last,
        };
      }
      if (until === 'approval' && activity.state === 'waiting-approval') {
        return {
          sessionId,
          matched: true,
          timedOut: false,
          reason: 'already_waiting_approval',
          activity,
          cursor: (await events.bounds()).last,
        };
      }

      return await new Promise<SessionWaitResult>((resolve) => {
        let settled = false;
        const grant = shareGrants.get(req);
        const webSessionId = webSessionIds.get(req);
        let timer: NodeJS.Timeout | undefined;
        let poll: NodeJS.Timeout | undefined;
        let unsubscribe: (() => void) | undefined;
        let unsubscribeBus: (() => void) | undefined;

        const finish = (result: SessionWaitResult) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (poll) clearInterval(poll);
          unsubscribe?.();
          unsubscribeBus?.();
          shutdown.signal.removeEventListener('abort', onAbort);
          reply.raw.removeListener('close', onClose);
          resolve(result);
        };
        const onAbort = () =>
          finish({
            sessionId,
            matched: false,
            timedOut: true,
            reason: 'aborted',
            activity,
            cursor: seenCursor,
          });
        const onClose = () => {
          if (!reply.raw.writableEnded) onAbort();
        };

        let checking = false;
        const checkReplay = () => {
          if (checking || settled) return;
          checking = true;
          void (async () => {
            try {
              if (grant && !(await journal.resolveShareSession(grant.token))) {
                finish({
                  sessionId,
                  matched: false,
                  timedOut: true,
                  reason: 'revoked',
                  activity,
                  cursor: seenCursor,
                });
                return;
              }
              if (
                webSessionId &&
                journal.webSessions &&
                !(await journal.webSessions.isActive(webSessionId))
              ) {
                finish({
                  sessionId,
                  matched: false,
                  timedOut: true,
                  reason: 'revoked',
                  activity,
                  cursor: seenCursor,
                });
                return;
              }
              const hit = await scanReplay();
              if (hit) finish(hit);
            } finally {
              checking = false;
            }
          })();
        };

        unsubscribe = events.subscribe(({ event }) => {
          if (event.source === 'plugin') return;
          if (event.sessionId !== sessionId || event.cursor <= seenCursor) return;
          seenCursor = event.cursor;
          if (event.activity) activity = event.activity;
          const reason = matchesWaitEvent(until, event);
          if (reason) {
            finish({
              sessionId,
              matched: true,
              timedOut: false,
              reason,
              activity: activityAfterEvent(event, activity),
              cursor: event.cursor,
            });
          }
        });
        unsubscribeBus = eventBus.subscribe((message) => {
          if (
            message.type === 'web_session.revoked' &&
            webSessionId &&
            message.sessionId === webSessionId
          ) {
            finish({
              sessionId,
              matched: false,
              timedOut: true,
              reason: 'revoked',
              activity,
              cursor: seenCursor,
            });
            return;
          }
          if (
            message.type === 'event.appended' &&
            (!message.sessionId || message.sessionId === sessionId)
          ) {
            checkReplay();
          }
        });

        if (shutdown.signal.aborted) {
          onAbort();
          return;
        }
        checkReplay();

        shutdown.signal.addEventListener('abort', onAbort, { once: true });
        reply.raw.once('close', onClose);
        poll = setInterval(checkReplay, 500);
        poll.unref();
        timer = setTimeout(() => {
          void (async () => {
            const last = await events.bounds().then(
              (b) => b.last,
              () => seenCursor,
            );
            finish({
              sessionId,
              matched: false,
              timedOut: true,
              reason: 'timeout',
              activity,
              cursor: Math.max(seenCursor, last),
            });
          })();
        }, timeoutSeconds * 1000);
        timer.unref();
      });
    },
  );
  api.get<{ Params: { requestId: string } }>(
    '/operations/:requestId',
    {
      schema: {
        params: {
          type: 'object',
          required: ['requestId'],
          properties: { requestId: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (req) => {
      const grant = shareGrants.get(req);
      const principal = principals.get(req);
      const operation = await readRecordedOperation(req.params.requestId, {
        owner: resolvePreClaimOwner({ principal, shareGrant: grant }),
        ...(grant ? { allowedSessionId: grant.sessionId } : {}),
      });
      if (grant && operation.sessionId !== grant.sessionId)
        throw new PierError('share_scope_denied', '当前分享权限仅限访问指定的单个会话。', 403);
      if (principal?.role === 'user') {
        await authorizePrincipalSession(principal, 'read', operation.sessionId, req);
      }
      if (!grant) {
        const inputBindings = resolveJournalInputBindings(journal);
        const binding = await inputBindings?.getByOperation(req.params.requestId);
        if (binding) {
          return { ...operation, binding: summarizeInputBinding(binding) };
        }
      }
      return operation;
    },
  );
}
