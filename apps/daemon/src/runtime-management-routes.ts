import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import type { RuntimeManagement } from './runtime-catalog.ts';

const root = '/runtime-management';

const installSchema = z.strictObject({
  id: z.string().min(1).max(200).optional(),
  package: z.string().min(1).max(300).optional(),
  registry: z.string().min(1).max(500).optional(),
});

export function runtimeManagementRoutes(
  api: FastifyInstance,
  requireAdmin: (request: FastifyRequest) => void,
  manage: RuntimeManagement,
) {
  function input<T>(request: FastifyRequest, schema: z.ZodType<T>) {
    requireAdmin(request);
    const result = schema.safeParse(request.body);
    if (Object.keys(request.query as object).length || !result.success)
      throw new PierError('invalid_request', '运行时管理请求参数无效。', 400);
    return result.data;
  }

  api.get(root, async (req) => {
    requireAdmin(req);
    return manage(undefined, []);
  });

  api.post(root + '/install', async (req) => {
    const body = input(req, installSchema);
    return manage({ action: 'install', ...body }, []);
  });

  api.post<{ Params: { id: string } }>(root + '/:id/reinstall', async (req) => {
    input(req, z.undefined());
    return manage({ action: 'reinstall', id: req.params.id }, []);
  });

  api.post<{ Params: { id: string } }>(root + '/:id/remove', async (req) => {
    input(req, z.undefined());
    return manage({ action: 'remove', id: req.params.id }, []);
  });
}
