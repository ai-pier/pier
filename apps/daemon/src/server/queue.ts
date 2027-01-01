import {
  PierError,
  type SendQueuedMessageNowIntent,
  type SendQueuedMessageNowResult,
  type SessionQueueCancelResult,
  type SessionQueueListResult,
} from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { params, sessionQueueItemParams } from './schemas.ts';
import type { ServerContext } from '../server.ts';
import { isDetailQueueable } from '../session-queue-manager.ts';

const sendNowIntentSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('direct') }),
  z.strictObject({ mode: z.literal('steer'), turnId: z.string().min(1).max(256) }),
  z.strictObject({ mode: z.literal('interrupt'), turnId: z.string().min(1).max(256) }),
]);

const sendNowBodySchema = z
  .strictObject({
    intent: sendNowIntentSchema.optional(),
  })
  .optional();

export function registerQueueRoutes(
  api: FastifyInstance,
  {
    service,
    sessionGroups,
    sessionQueue,
    shareGrants,
    principals,
    verifyShareableSession,
  }: ServerContext,
) {
  api.get<{ Params: { id: string } }>(
    '/sessions/:id/queue',
    { schema: { params } },
    async (req): Promise<SessionQueueListResult> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '分享链接无权查看会话排队队列。', 403);
      }
      const sessionId = req.params.id;
      await verifyShareableSession(sessionId);
      let detail;
      try {
        detail = await service.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' });
      } catch (error) {
        if (error instanceof PierError && error.code === 'device_offline') {
          const items = await sessionQueue.listActive(sessionId);
          return { sessionId, queueable: sessionQueue.enabled, items };
        }
        throw error;
      }
      const projected = await sessionQueue.projectDetail(sessionId, detail);
      return {
        sessionId,
        queueable: sessionQueue.enabled && isDetailQueueable(detail),
        items: projected.queuedMessages ?? [],
      };
    },
  );

  api.delete<{ Params: { id: string; queuedId: string } }>(
    '/sessions/:id/queue/:queuedId',
    { schema: { params: sessionQueueItemParams } },
    async (req): Promise<SessionQueueCancelResult> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '分享链接无权取消排队消息。', 403);
      }
      const { id: sessionId, queuedId } = req.params;
      await verifyShareableSession(sessionId);
      const principal = principals.get(req);
      if (principal?.role === 'user') {
        const existing = await sessionQueue.findById(sessionId, queuedId);
        if (existing?.ownerId && existing.ownerId !== principal.id) {
          throw new PierError('session_access_denied', '无权取消其他用户的排队消息。', 403);
        }
      }
      const outcome = await sessionQueue.cancel(sessionId, queuedId);
      if (outcome === 'not_found') {
        throw new PierError('queue_item_not_found', '未找到对应的排队消息。', 404);
      }
      if (outcome === 'already_dispatching') {
        throw new PierError('queue_dispatching', '该消息已进入发送流程，无法取消。', 409);
      }
      if (outcome === 'already_settled') {
        throw new PierError('queue_already_settled', '该排队消息已送达或已取消。', 409);
      }
      return {
        sessionId,
        queuedId,
        cancelled: true,
      };
    },
  );

  api.post<{
    Params: { id: string; queuedId: string };
    Body?: { intent?: SendQueuedMessageNowIntent };
  }>(
    '/sessions/:id/queue/:queuedId/send-now',
    { schema: { params: sessionQueueItemParams } },
    async (req): Promise<SendQueuedMessageNowResult> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '分享链接无权立即发送排队消息。', 403);
      }
      const { id: sessionId, queuedId } = req.params;
      await verifyShareableSession(sessionId);
      await sessionGroups.assertWritableSessionMember(sessionId);
      const parsedBody = sendNowBodySchema.safeParse(req.body ?? undefined);
      if (!parsedBody.success) {
        throw new PierError('invalid_request', '立即发送意图参数格式无效。', 400);
      }
      const principal = principals.get(req);
      if (principal?.role === 'user') {
        const existing = await sessionQueue.findById(sessionId, queuedId);
        if (existing?.ownerId && existing.ownerId !== principal.id) {
          throw new PierError('session_access_denied', '无权操作其他用户的排队消息。', 403);
        }
      }
      const result = await sessionQueue.sendNow(sessionId, queuedId, parsedBody.data?.intent);
      req.log.info(
        {
          session: sessionId,
          queuedId,
          mode: result.mode,
          ...(parsedBody.data?.intent && { intentMode: parsedBody.data.intent.mode }),
          ...(result.interruptedTurnId && { interruptedTurnId: result.interruptedTurnId }),
        },
        'pier.queue.send_now',
      );
      return result;
    },
  );
}
