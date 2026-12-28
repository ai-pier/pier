import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import type { RuntimeFailure, RuntimeManagement } from './runtime-catalog.ts';
import type { WorkspaceRestartManager } from './workspace-restart.ts';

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
  restart: WorkspaceRestartManager,
  failures: () => readonly RuntimeFailure[] = () => [],
) {
  function input<T>(request: FastifyRequest, schema: z.ZodType<T>) {
    requireAdmin(request);
    const result = schema.safeParse(request.body);
    if (Object.keys(request.query as object).length || !result.success)
      throw new PierError('invalid_request', '运行时管理请求参数无效。', 400);
    return result.data;
  }

  const view = async (change?: Parameters<RuntimeManagement>[0]) => ({
    ...(await manage(change, failures())),
    canSelfRestart: restart.canSelfRestart,
  });

  api.get(root, async (req) => {
    requireAdmin(req);
    return view();
  });

  api.post(root + '/install', async (req) => {
    const body = input(req, installSchema);
    return view({ action: 'install', ...body });
  });

  api.post<{ Params: { id: string } }>(root + '/:id/reinstall', async (req) => {
    input(req, z.undefined());
    return view({ action: 'reinstall', id: req.params.id });
  });

  api.post<{ Params: { id: string } }>(root + '/:id/remove', async (req) => {
    input(req, z.undefined());
    return view({ action: 'remove', id: req.params.id });
  });
}
