import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import { sourceInputSchema } from './plugin-catalog.ts';
import type { PluginManagement, PluginLoadFailure } from './plugins.ts';

const enableOptions = z.strictObject({ replaceConflicts: z.boolean().optional() });
const installOptions = enableOptions.extend({ sourceId: z.string().min(1).optional() });
const root = '/plugin-management';

export function pluginManagementRoutes(
  api: FastifyInstance,
  requireAdmin: (request: FastifyRequest) => void,
  manage: PluginManagement,
  failures: () => Promise<PluginLoadFailure[]>,
) {
  function input<T>(request: FastifyRequest, schema: z.ZodType<T>) {
    requireAdmin(request);
    const result = schema.safeParse(request.body);
    if (Object.keys(request.query as object).length || !result.success)
      throw new PierError('invalid_request', '插件管理请求参数无效。', 400);
    return result.data;
  }

  api.get(root, async (req) => {
    requireAdmin(req);
    return manage(undefined, await failures());
  });
  api.post(root + '/sources', async (req) => {
    const source = input(req, sourceInputSchema);
    return manage({ action: 'addSource', source }, await failures());
  });
  api.delete<{ Params: { sourceId: string } }>(root + '/sources/:sourceId', async (req) => {
    input(req, z.undefined());
    return manage({ action: 'removeSource', id: req.params.sourceId }, await failures());
  });
  api.post(root + '/sources/refresh', async (req) => {
    input(req, z.undefined());
    return manage({ action: 'refreshSources' }, await failures());
  });
  for (const action of ['install', 'enable', 'disable', 'remove'] as const) {
    api.post<{ Params: { id: string } }>(root + '/:id/' + action, async (req) => {
      const { id } = req.params;
      if (action === 'install') {
        const options = input(req, installOptions.optional());
        const revision = req.headers['if-match']?.replace(/^"|"$/g, '');
        return manage({ action, id, revision, ...options }, await failures());
      }
      if (action === 'enable') {
        const options = input(req, enableOptions.optional());
        return manage({ action, id, ...options }, await failures());
      }
      input(req, z.undefined());
      return manage({ action, id }, await failures());
    });
  }
}
