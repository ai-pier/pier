import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  worldLayoutPutSchema,
  worldMarkReadSchema,
  worldPreferencesPatchSchema,
  type WorldPluginOptions,
} from './model.ts';
import { WorldStore } from './store-sqlite.ts';
import { WorldEngine } from './world-engine.ts';
import { worldTools } from './tools.ts';

export async function registerWorldServer(
  host: PierPluginServerHost,
  options: WorldPluginOptions = {},
): Promise<{ close(): Promise<void> }> {
  const store = new WorldStore(host.stateDir);
  const engine = new WorldEngine(store, host, options);
  const unsubscribes: Array<() => void> = [];

  for (const tool of worldTools) {
    host.registerAgentTool(tool);
  }

  unsubscribes.push(host.onEvent((event) => engine.handleEvent(event)));
  unsubscribes.push(host.onHumanSendLifecycle((event) => engine.handleHumanSendLifecycle(event)));
  unsubscribes.push(host.onSessionCreated((info) => engine.handleSessionCreated(info)));

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      api.get('/plugins/world/snapshot', async (req) => {
        const snapshot = await engine.buildSnapshot(req);
        return { snapshot };
      });

      api.get<{ Querystring: { groupKey?: unknown } }>(
        '/plugins/world/building-sessions',
        async (req) => {
          const groupKey = typeof req.query?.groupKey === 'string' ? req.query.groupKey.trim() : '';
          if (!groupKey || groupKey.length > 260) {
            throw new PierError('invalid_request', '缺少有效的建筑 groupKey 参数', 400);
          }
          return engine.listBuildingSessions(req, groupKey);
        },
      );

      api.patch<{ Body: unknown }>('/plugins/world/preferences', async (req) => {
        const parsed = worldPreferencesPatchSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new PierError(
            'invalid_request',
            `无效的游戏偏好参数：${parsed.error.issues[0]?.message ?? 'unknown'}`,
            400,
          );
        }
        const principal = host.getRequestPrincipal(req);
        const profile = engine.updatePreferences(principal, parsed.data);
        return { profile };
      });

      api.put<{ Body: unknown }>('/plugins/world/layout', async (req) => {
        const parsed = worldLayoutPutSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new PierError(
            'invalid_request',
            `无效的建筑布局参数：${parsed.error.issues[0]?.message ?? 'unknown'}`,
            400,
          );
        }
        const principal = host.getRequestPrincipal(req);
        const layout = engine.saveBuildingLayout(principal, parsed.data);
        return { layout };
      });

      api.post('/plugins/world/layout/reset', async (req) => {
        const principal = host.getRequestPrincipal(req);
        engine.resetBuildingLayouts(principal);
        return { ok: true };
      });

      api.post<{ Body: unknown }>('/plugins/world/sessions/read', async (req) => {
        const parsed = worldMarkReadSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new PierError(
            'invalid_request',
            `无效的已读参数：${parsed.error.issues[0]?.message ?? 'unknown'}`,
            400,
          );
        }
        const principal = host.getRequestPrincipal(req);
        await engine.markSessionsRead(principal, parsed.data.sessionIds);
        return { ok: true };
      });
    },
    { allowUserPrincipals: true },
  );

  return {
    async close() {
      for (const stop of unsubscribes.splice(0)) stop();
      store.close();
    },
  };
}
