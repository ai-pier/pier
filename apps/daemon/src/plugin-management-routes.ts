import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import { sourceInputSchema } from './plugin-catalog.ts';
import type { PluginManagement, PluginLoadFailure } from './plugins.ts';
import type { WorkspaceRestartManager } from './workspace-restart.ts';

const enableOptions = z.strictObject({ replaceConflicts: z.boolean().optional() });
const installOptions = enableOptions.extend({ sourceId: z.string().min(1).optional() });
const root = '/plugin-management';

export function pluginManagementRoutes(
  api: FastifyInstance,
  requireAdmin: (request: FastifyRequest) => void,
  manage: PluginManagement,
  failures: () => Promise<PluginLoadFailure[]>,
  restart: WorkspaceRestartManager,
) {
  function input<T>(request: FastifyRequest, schema: z.ZodType<T>) {
    requireAdmin(request);
    const result = schema.safeParse(request.body);
    if (Object.keys(request.query as object).length || !result.success)
      throw new PierError('invalid_request', '插件管理请求参数无效。', 400);
    return result.data;
  }

  const view = async (change?: Parameters<PluginManagement>[0]) => ({
    ...(await manage(change, await failures())),
    canSelfRestart: restart.canSelfRestart,
  });

  api.get(root, async (req) => {
    requireAdmin(req);
    return view();
  });
  api.post(root + '/sources', async (req) => {
    const source = input(req, sourceInputSchema);
    return view({ action: 'addSource', source });
  });
  api.delete<{ Params: { sourceId: string } }>(root + '/sources/:sourceId', async (req) => {
    input(req, z.undefined());
    return view({ action: 'removeSource', id: req.params.sourceId });
  });
  api.post(root + '/sources/refresh', async (req) => {
    input(req, z.undefined());
    return view({ action: 'refreshSources' });
  });
  for (const action of ['install', 'enable', 'disable', 'remove'] as const) {
    api.post<{ Params: { id: string } }>(root + '/:id/' + action, async (req) => {
      const { id } = req.params;
      if (action === 'install') {
        const options = input(req, installOptions.optional());
        const revision = req.headers['if-match']?.replace(/^"|"$/g, '');
        return view({ action, id, revision, ...options });
      }
      if (action === 'enable') {
        const options = input(req, enableOptions.optional());
        return view({ action, id, ...options });
      }
      input(req, z.undefined());
      return view({ action, id });
    });
  }
}
