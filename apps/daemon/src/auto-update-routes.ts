import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError, type Session } from '@ai-pier/core';
import { z } from 'zod';
import { autoUpdateConfigPatchSchema } from './auto-update-config.ts';
import {
  createAutoUpdateScheduler,
  type AutoUpdateApplyPlan,
  type AutoUpdateScheduler,
} from './auto-update-scheduler.ts';
import {
  detectSelfRestart,
  type SelfRestartEvidence,
  type WorkspaceRestartManager,
} from './workspace-restart.ts';
import type { ShutdownPhases } from './shutdown-phases.ts';

export interface AttachAutoUpdateServerContext {
  app: FastifyInstance;
  journal: { directory: string };
  serverVersion: string;
  shutdownPhases: ShutdownPhases;
  events: {
    catalogAfter(cursor: number): Promise<{ list: { sessions: readonly Session[] } } | undefined>;
  };
  activePluginWsConnections: { readonly size: number };
  isDraining(): boolean;
  canSelfRestart?: boolean;
  triggerAutoUpdate?: (plan: AutoUpdateApplyPlan) => Promise<void>;
  autoUpdateScheduler?: AutoUpdateScheduler;
}

export function attachAutoUpdateToServer(
  context: AttachAutoUpdateServerContext,
): AutoUpdateScheduler {
  let activeWrites = 0;
  const trackedWrites = new WeakSet<object>();

  const getSelfRestart: (() => SelfRestartEvidence) | undefined =
    context.canSelfRestart !== undefined
      ? () => ({
          canSelfRestart: context.canSelfRestart!,
          entryScript: detectSelfRestart(context.journal.directory).entryScript,
        })
      : undefined;

  const scheduler =
    context.autoUpdateScheduler ??
    createAutoUpdateScheduler({
      stateDir: context.journal.directory,
      currentVersion: context.serverVersion,
      listLocalSessions: async () => (await context.events.catalogAfter(0))?.list.sessions,
      hasActiveInteractions: () => activeWrites > 0 || context.activePluginWsConnections.size > 0,
      isDraining: context.isDraining,
      getSelfRestart,
      triggerUpgrade:
        context.triggerAutoUpdate ??
        (async () => {
          throw new Error('当前宿主未配置后台自动升级执行器。');
        }),
      log: context.app.log,
    });

  context.app.addHook('onRequest', async (request) => {
    const method = request.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    if (request.url.startsWith('/api/system/auto-update')) return;
    trackedWrites.add(request);
    activeWrites += 1;
    scheduler.notifyActivity();
  });

  const releaseWrite = (request: FastifyRequest) => {
    if (!trackedWrites.has(request)) return;
    trackedWrites.delete(request);
    activeWrites = Math.max(0, activeWrites - 1);
  };

  context.app.addHook('onResponse', async (request) => {
    releaseWrite(request);
  });
  context.app.addHook('onError', async (request) => {
    releaseWrite(request);
  });

  context.app.addHook('onReady', async () => {
    scheduler.start();
  });

  context.shutdownPhases.register(
    'beforeTransport',
    'auto-update-scheduler',
    () => {
      scheduler.close();
    },
    15,
  );

  return scheduler;
}

const applyBodySchema = z
  .strictObject({
    force: z.boolean().optional(),
  })
  .optional();

export function registerAutoUpdateRoutes(
  api: FastifyInstance,
  requireAdmin: (request: FastifyRequest) => void,
  scheduler: AutoUpdateScheduler,
  workspaceRestart: WorkspaceRestartManager,
) {
  api.get('/system/auto-update', async (request) => {
    requireAdmin(request);
    return scheduler.getStatus();
  });

  api.patch('/system/auto-update', async (request) => {
    requireAdmin(request);
    const parsed = autoUpdateConfigPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `自动更新配置参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    return scheduler.updateConfig(parsed.data);
  });

  api.post('/system/auto-update/check', async (request) => {
    requireAdmin(request);
    return scheduler.checkNow();
  });

  api.post('/system/auto-update/apply', async (request, reply) => {
    requireAdmin(request);
    const parsed = applyBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new PierError('invalid_request', '立即更新请求参数无效。', 400);
    }

    const status = await scheduler.getStatus();
    if (!status.eligible) {
      throw new PierError(
        status.ineligibleReason ?? 'auto_update_ineligible',
        status.ineligibleMessage ?? '当前运行方式不支持自动更新与重启。',
        409,
      );
    }

    let prepared;
    try {
      prepared = await scheduler.prepareApply({ force: parsed.data?.force === true });
    } catch (error) {
      throw new PierError(
        'auto_update_failed',
        error instanceof Error ? error.message : String(error),
        409,
      );
    }

    if (!prepared.applied || !prepared.trigger) {
      return {
        updating: false,
        reason: prepared.reason ?? 'up_to_date',
        status: prepared.status,
      };
    }

    const claim = await workspaceRestart.claim();
    if (!claim.ok) {
      throw new PierError(claim.code, claim.message, claim.status);
    }

    reply.code(202);
    reply.send({
      updating: true,
      expectedReturnSec: prepared.expectedReturnSec,
      targetVersion: prepared.targetVersion,
      pendingExtensions: prepared.pendingExtensions,
    });

    const trigger = prepared.trigger;
    setImmediate(() => {
      void workspaceRestart.runCustomTrigger(trigger).catch((error: unknown) => {
        api.log.error(
          { error: error instanceof Error ? error.message : String(error) },
          'pier.auto_update.apply_trigger_failed',
        );
      });
    });
    return reply;
  });
}
