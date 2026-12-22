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
  workspaceRestart: WorkspaceRestartManager;
  events: {
    catalogAfter(cursor: number): Promise<{ list: { sessions: readonly Session[] } } | undefined>;
    subscribe?(listener: (entry: { event?: { sessionId?: string } }) => void): () => void;
  };
  activePluginWsConnections: { readonly size: number };
  isDraining(): boolean;
  canSelfRestart?: boolean;
  triggerAutoUpdate?: (plan: AutoUpdateApplyPlan) => Promise<void>;
  autoUpdateScheduler?: AutoUpdateScheduler;
}

function isPassivePollingOrStaticUrl(rawUrl: string): boolean {
  const path = rawUrl.split('?')[0] ?? rawUrl;
  return (
    path === '/healthz' ||
    path === '/readyz' ||
    path === '/api/events' ||
    path === '/api/access/password/status' ||
    path.startsWith('/api/system/auto-update') ||
    !path.startsWith('/api/')
  );
}

function isUpdateAdmissionExemptUrl(rawUrl: string, method: string): boolean {
  const path = rawUrl.split('?')[0] ?? rawUrl;
  const upper = method.toUpperCase();
  return (
    path === '/healthz' ||
    path === '/readyz' ||
    path === '/api/access/password/status' ||
    path === '/api/plugins/diagnostics' ||
    (upper === 'GET' && path === '/api/system/auto-update') ||
    !path.startsWith('/api/')
  );
}

function isAnyStreamOrUpgradeRequest(request: FastifyRequest): boolean {
  const path = (request.url.split('?')[0] ?? request.url).toLowerCase();
  const accept = String(request.headers.accept ?? '').toLowerCase();
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
  return (
    path === '/api/events' ||
    path === '/api/device-link' ||
    path === '/api/device-stream' ||
    accept.includes('text/event-stream') ||
    upgrade === 'websocket' ||
    path.includes('/stream')
  );
}

function isActiveBusinessStreamRequest(request: FastifyRequest): boolean {
  if (request.method.toUpperCase() !== 'GET') return false;
  if (isPassivePollingOrStaticUrl(request.url)) return false;
  const accept = String(request.headers.accept ?? '').toLowerCase();
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
  return (
    accept.includes('text/event-stream') ||
    upgrade === 'websocket' ||
    request.url.includes('/stream')
  );
}

export function attachAutoUpdateToServer(
  context: AttachAutoUpdateServerContext,
): AutoUpdateScheduler {
  let activeWrites = 0;
  let activeBusinessStreams = 0;
  const trackedWrites = new WeakSet<object>();
  const trackedStreams = new WeakSet<object>();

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
      hasActiveInteractions: () =>
        activeWrites > 0 || activeBusinessStreams > 0 || context.activePluginWsConnections.size > 0,
      isDraining: context.isDraining,
      claimRestart: () => context.workspaceRestart.claim(),
      releaseRestartClaim: () => context.workspaceRestart.releaseClaim(),
      runClaimedTrigger: (trigger) => context.workspaceRestart.runCustomTrigger(trigger),
      getSelfRestart,
      triggerUpgrade:
        context.triggerAutoUpdate ??
        (async () => {
          throw new Error('当前宿主未配置后台自动升级执行器。');
        }),
      log: context.app.log,
    });

  // Subscribe to native/session event stream so short native bursts between polls reset idle grace.
  const unsubscribeEvents = context.events.subscribe?.((entry) => {
    if (entry?.event?.sessionId) scheduler.notifyActivity();
  });

  context.app.addHook('onRequest', async (request) => {
    const method = request.method.toUpperCase();
    const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    const isStreamOrWs = isAnyStreamOrUpgradeRequest(request);

    // P0-2: During irreversible update handoff window, freeze new writes, SSE/event streams,
    // and WebSocket upgrades with retryable 503 while keeping health/status probes open.
    if (
      scheduler.isUpdatingForRestart() &&
      !isUpdateAdmissionExemptUrl(request.url, method) &&
      (isWrite || isStreamOrWs)
    ) {
      throw new PierError(
        'daemon_restarting_for_update',
        '服务正在执行自动更新并重启，请稍后重试。',
        503,
      );
    }

    if (isWrite && !request.url.startsWith('/api/system/auto-update')) {
      trackedWrites.add(request);
      activeWrites += 1;
      scheduler.notifyActivity();
      return;
    }

    if (isActiveBusinessStreamRequest(request)) {
      trackedStreams.add(request);
      activeBusinessStreams += 1;
      scheduler.notifyActivity();
    }
  });

  const releaseTracked = (request: FastifyRequest) => {
    if (trackedWrites.has(request)) {
      trackedWrites.delete(request);
      activeWrites = Math.max(0, activeWrites - 1);
      scheduler.notifyActivity();
    }
    if (trackedStreams.has(request)) {
      trackedStreams.delete(request);
      activeBusinessStreams = Math.max(0, activeBusinessStreams - 1);
      scheduler.notifyActivity();
    }
  };

  context.app.addHook('onResponse', async (request) => {
    releaseTracked(request);
  });
  context.app.addHook('onError', async (request) => {
    releaseTracked(request);
  });

  context.app.addHook('onReady', async () => {
    scheduler.start();
  });

  context.shutdownPhases.register(
    'beforeTransport',
    'auto-update-scheduler',
    () => {
      unsubscribeEvents?.();
      scheduler.close();
    },
    15,
  );

  return scheduler;
}

const checkBodySchema = z.strictObject({}).optional();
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
    const parsed = checkBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new PierError('invalid_request', '检查更新请求参数无效。', 400);
    }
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
      prepared = await scheduler.prepareApply({
        force: parsed.data?.force === true,
        onAborted: () => workspaceRestart.releaseClaim(),
      });
    } catch (error) {
      throw new PierError(
        'auto_update_failed',
        error instanceof Error ? error.message : String(error),
        409,
      );
    }

    if (!prepared.applied || !prepared.trigger) {
      if (prepared.reason === 'backed_off') {
        throw new PierError(
          'auto_update_backed_off',
          `上次更新失败正处于退避保护期（至 ${prepared.pausedUntil ?? ''}），如需立即重试请使用强制更新（--force）。`,
          409,
        );
      }
      if (prepared.reason === 'daemon_busy') {
        throw new PierError(
          'daemon_busy',
          '当前有活跃任务或交互流正在运行，暂缓更新重启；如需立即打断请使用强制更新（--force）。',
          409,
        );
      }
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
