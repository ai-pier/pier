import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { StandbyEngine } from './engine.ts';
import {
  standbyDismissReturnInputSchema,
  standbyPolicyPutSchema,
  standbyReturnInputSchema,
  standbyReturnRecipeInputSchema,
  standbySwitchInputSchema,
  type StandbyPluginOptions,
} from './model.ts';
import { PostgresStandbyStore } from './store-postgres.ts';
import { SqliteStandbyStore } from './store-sqlite.ts';
import type { StandbyStoreLike } from './store-types.ts';
import { standbyTools } from './tools.ts';

function requireAdmin(host: PierPluginServerHost, req: FastifyRequest): void {
  const principal = host.getRequestPrincipal(req);
  if (!principal || principal.role !== 'admin') {
    throw new PierError('forbidden', '仅工作区管理员可管理自动顶班与备用账号。', 403);
  }
}

export async function registerStandbyServer(
  host: PierPluginServerHost,
  options: StandbyPluginOptions = {},
): Promise<{ close(): Promise<void> }> {
  let store: StandbyStoreLike;
  if (host.database) {
    const pgStore = new PostgresStandbyStore(host.database);
    await pgStore.init();
    store = pgStore;
  } else {
    store = new SqliteStandbyStore(host.stateDir);
  }

  const engine = new StandbyEngine(store, host, options);
  const unsubscribes: Array<() => void> = [];

  for (const tool of standbyTools) {
    host.registerAgentTool(tool);
  }

  // Standalone (non-matter/non-captain) sessions handed over by Standby get 1-hop target redirect.
  host.registerSessionTargetResolver?.((sessionId) => store.getLatestStandaloneRedirect(sessionId));

  // Generic worker dispatch profile override for 3-state standby (worker_only / both).
  if (host.registerDispatchProfileOverrideProvider) {
    unsubscribes.push(
      host.registerDispatchProfileOverrideProvider((ctx) =>
        engine.resolveDispatchProfileOverride(ctx),
      ),
    );
  }

  // Reconcile any interrupted in-flight switches and restore persisted hysteresis recovery timers.
  await engine.start();

  unsubscribes.push(host.onEvent((event) => engine.handleEvent(event)));
  if (host.onPluginEvent) {
    unsubscribes.push(host.onPluginEvent((event) => engine.handleEvent(event)));
  }

  host.registerRoutes((rawApi) => {
    const api = rawApi as FastifyInstance;

    api.get('/plugins/standby/policy', async (req) => {
      requireAdmin(host, req);
      const policy = await engine.getPolicy();
      return { policy };
    });

    api.put<{ Body: unknown }>('/plugins/standby/policy', async (req) => {
      requireAdmin(host, req);
      const parsed = standbyPolicyPutSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `顶班配置参数无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
          400,
        );
      }
      const policy = await engine.updatePolicy(parsed.data);
      return { policy };
    });

    api.get<{ Querystring: { sessionId?: string; matterId?: string; limit?: string } }>(
      '/plugins/standby/status',
      async (req) => {
        requireAdmin(host, req);
        const parsedLimit = req.query.limit ? Number(req.query.limit) : undefined;
        return engine.getStatus({
          ...(req.query.sessionId && { sessionId: req.query.sessionId.trim() }),
          ...(req.query.matterId && { matterId: req.query.matterId.trim() }),
          ...(parsedLimit && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
        });
      },
    );

    api.get('/plugins/standby/candidates', async (req) => {
      requireAdmin(host, req);
      return engine.listCandidates();
    });

    api.post<{ Body: unknown }>('/plugins/standby/switch', async (req) => {
      requireAdmin(host, req);
      const parsed = standbySwitchInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `换号参数无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
          400,
        );
      }
      return engine.manualSwitch(parsed.data, req);
    });

    api.post<{ Body: unknown }>('/plugins/standby/return', async (req) => {
      requireAdmin(host, req);
      const parsed = standbyReturnInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `切回原号参数无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
          400,
        );
      }
      return engine.returnToOrigin(parsed.data, req);
    });

    api.post<{ Body: unknown }>('/plugins/standby/return-recipe', async (req) => {
      requireAdmin(host, req);
      const parsed = standbyReturnRecipeInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `切回主力方案参数无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
          400,
        );
      }
      return engine.returnRecipe(parsed.data, req);
    });

    api.post<{ Body: unknown }>('/plugins/standby/dismiss-return', async (req) => {
      requireAdmin(host, req);
      const parsed = standbyDismissReturnInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `忽略恢复提醒参数无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
          400,
        );
      }
      return engine.dismissReturn(parsed.data);
    });
  });

  return {
    async close() {
      for (const stop of unsubscribes.splice(0)) stop();
      engine.close();
      await store.close();
    },
  };
}
