import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError, type Session } from '@ai-pier/core';
import { z } from 'zod';
import { autoUpdateConfigPatchSchema } from './auto-update-config.ts';
import { autoUpdateDeferInputSchema } from './auto-update-countdown.ts';
import {
  createAutoUpdateScheduler,
  type AutoUpdateApplyPlan,
  type AutoUpdateScheduler,
} from './auto-update-scheduler.ts';
import { executeAutoUpdateApply } from './device-auto-update-rpc.ts';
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

const DEVICE_AUTO_UPDATE_PATH_RE = /^\/api\/devices\/[^/]+\/auto-update(?:\/(?:check|apply))?$/;
const DEVICE_AUTO_UPDATE_STATUS_PATH_RE = /^\/api\/devices\/[^/]+\/auto-update$/;

function isAutoUpdateApiPath(path: string): boolean {
  return path.startsWith('/api/system/auto-update') || DEVICE_AUTO_UPDATE_PATH_RE.test(path);
}

function isPassivePollingOrStaticUrl(rawUrl: string): boolean {
  const path = rawUrl.split('?')[0] ?? rawUrl;
  return (
    path === '/healthz' ||
    path === '/readyz' ||
    path === '/api/events' ||
    path === '/api/access/password/status' ||
    isAutoUpdateApiPath(path) ||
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
    (upper === 'POST' && path === '/api/devices/maintenance') ||
    (upper === 'GET' &&
      (path === '/api/system/auto-update' || DEVICE_AUTO_UPDATE_STATUS_PATH_RE.test(path))) ||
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
      hasActiveWrites: () => activeWrites > 0,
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

  context.app.addHook('onRequest', async (request, reply) => {
    const method = request.method.toUpperCase();
    const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    const isStreamOrWs = isAnyStreamOrUpgradeRequest(request);

    // P0-2: Only freeze new external writes, SSE/event streams, and WebSocket upgrades with retryable
    // 503 during the narrow process-switch (`restarting`) window (1-2s), keeping normal operations
    // uninterrupted throughout `preparing` / `installing` and allowing inherited ALS internal calls.
    const activeLease = context.shutdownPhases.barrier.currentLease();
    const isInheritedInternalCall = activeLease?.kind === 'internal';
    if (
      scheduler.isRestartFreezeActive() &&
      !isInheritedInternalCall &&
      !isUpdateAdmissionExemptUrl(request.url, method) &&
      (isWrite || isStreamOrWs)
    ) {
      const retryAfterSec = context.shutdownPhases.barrier.getRetryAfterSeconds();
      reply
        .header('Retry-After', String(retryAfterSec))
        .header('X-Pier-Maintenance', '1')
        .header('X-Pier-Lifecycle-State', 'draining');
      throw new PierError(
        'daemon_restarting_for_update',
        '服务正在执行自动更新并重启，请稍后重试。',
        503,
        undefined,
        { maintenance: true, retryAfterSec },
      );
    }

    const path = request.url.split('?')[0] ?? request.url;
    if (isWrite && !isAutoUpdateApiPath(path) && path !== '/api/devices/maintenance') {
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

  const trackedCloseAttached = new WeakSet<object>();
  const trackedHandlerStarted = new WeakSet<object>();
  context.app.addHook('preHandler', async (request) => {
    if (trackedWrites.has(request)) {
      trackedHandlerStarted.add(request);
    }
  });
  context.app.addHook('onSend', async (request, reply, payload) => {
    if (trackedWrites.has(request) || trackedStreams.has(request)) {
      if (reply.raw.destroyed || reply.raw.closed || reply.raw.writableEnded) {
        releaseTracked(request);
      } else if (!trackedCloseAttached.has(request)) {
        trackedCloseAttached.add(request);
        reply.raw.once('close', () => releaseTracked(request));
      }
    }
    return payload;
  });
  context.app.addHook('onResponse', async (request) => {
    releaseTracked(request);
  });
  context.app.addHook('onError', async (request) => {
    releaseTracked(request);
  });
  context.app.addHook('onRequestAbort', async (request) => {
    if (trackedStreams.has(request) || !trackedHandlerStarted.has(request)) {
      releaseTracked(request);
    }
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

  api.post('/system/auto-update/defer', async (request) => {
    requireAdmin(request);
    const body = request.body === undefined ? {} : request.body;
    const parsed = autoUpdateDeferInputSchema.safeParse(body);
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `暂缓或跳过更新参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    return scheduler.deferUpdate(parsed.data);
  });

  api.post('/system/auto-update/apply', async (request, reply) => {
    requireAdmin(request);
    const parsed = applyBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new PierError('invalid_request', '立即更新请求参数无效。', 400);
    }

    const execution = await executeAutoUpdateApply(scheduler, workspaceRestart, {
      force: parsed.data?.force === true,
      onTriggerError: (error) => {
        api.log.error(
          { error: error instanceof Error ? error.message : String(error) },
          'pier.auto_update.apply_trigger_failed',
        );
      },
    });
    if (!execution.applied) {
      return execution.payload;
    }

    reply.code(202);
    reply.send(execution.payload);
    execution.schedule?.();
    return reply;
  });
}
