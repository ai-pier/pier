import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import { emptyBrokerStatusSummary } from '../runtime-broker-control.ts';
import type { ServerContext } from '../server.ts';

const reloadBodySchema = z.union([
  z.undefined(),
  z.strictObject({
    force: z.boolean().optional(),
  }),
]);

export function registerRuntimeBrokerRoutes(api: FastifyInstance, context: ServerContext) {
  api.get('/runtime-broker/status', async (req) => {
    context.requireAdmin(req);
    if (Object.keys((req.query as Record<string, unknown>) ?? {}).length > 0) {
      throw new PierError('invalid_request', '运行时托管状态查询参数无效。', 400);
    }
    if (!context.runtimeBroker) {
      return emptyBrokerStatusSummary(false, context.serverVersion);
    }
    return context.runtimeBroker.status();
  });

  api.post('/runtime-broker/reload', async (req) => {
    context.requireAdmin(req);
    if (Object.keys((req.query as Record<string, unknown>) ?? {}).length > 0) {
      throw new PierError('invalid_request', '运行时重载请求参数无效。', 400);
    }
    const parsed = reloadBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new PierError('invalid_request', '运行时重载请求体格式无效。', 400);
    }
    if (!context.runtimeBroker) {
      throw new PierError('runtime_unavailable', '当前服务未启用独立运行时托管进程。', 409);
    }
    return context.runtimeBroker.reload({ force: parsed.data?.force === true });
  });
}
