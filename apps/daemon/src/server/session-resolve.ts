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
  { service, events, node, uplinkManager, localDeviceId, requireAdmin }: ServerContext,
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
    let syncResult: { synced: boolean; syncMode: 'incremental' | 'catalog_pump' | 'offline' } = {
      synced: false,
      syncMode: 'offline',
    };
    if (syncToHub !== false) {
      const [primary, uplinks] = await Promise.all([
        node
          ? node.syncSession(session)
          : Promise.resolve({ synced: false, syncMode: 'offline' as const }),
        uplinkManager
          ? uplinkManager.syncSession(session)
          : Promise.resolve({ synced: false, syncMode: 'offline' as const }),
      ]);
      if (primary.synced || uplinks.synced) {
        syncResult = {
          synced: true,
          syncMode:
            primary.syncMode === 'incremental' || uplinks.syncMode === 'incremental'
              ? 'incremental'
              : primary.synced
                ? primary.syncMode
                : uplinks.syncMode,
        };
      }
    }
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
