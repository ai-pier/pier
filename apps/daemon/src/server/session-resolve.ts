import { z } from 'zod';
import {
  agentIdPattern,
  nativeIdPattern,
  PierError,
  type ResolveSessionResult,
} from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import { remoteSession } from '../device-hub.ts';
import type { ServerContext } from '../server.ts';

const resolveHintSchema = z
  .record(z.string().min(1).max(512), z.string().max(512))
  .refine((value) => Object.keys(value).length <= 16, 'hint 最多包含 16 个键');

const resolveSessionBodySchema = z
  .strictObject({
    agent: z.string().regex(agentIdPattern),
    nativeId: z.string().regex(nativeIdPattern).optional(),
    hint: resolveHintSchema.optional(),
    syncToHub: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.nativeId !== undefined || (data.hint !== undefined && Object.keys(data.hint).length > 0),
    '必须提供 nativeId 或非空 hint 之一',
  );

export function registerSessionResolveRoutes(
  api: FastifyInstance,
  { service, events, node, localDeviceId, requireAdmin }: ServerContext,
) {
  api.post('/sessions/resolve', async (req): Promise<ResolveSessionResult> => {
    requireAdmin(req);
    const parsed = resolveSessionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new PierError('invalid_request', '会话解析请求参数无效。', 400);
    }
    const { agent, nativeId, hint, syncToHub } = parsed.data;
    const session = await service.resolveSession({ agent, nativeId, hint });
    await events.upsertCatalogSession(session);
    const syncResult =
      syncToHub === false || !node
        ? { synced: false, syncMode: 'offline' as const }
        : await node.syncSession(session);
    return {
      sessionId: session.id,
      federatedSessionId: remoteSession(localDeviceId, session.id),
      nativeId: session.nativeId,
      deviceId: localDeviceId,
      session,
      synced: syncResult.synced,
      syncMode: syncResult.syncMode,
    };
  });
}
