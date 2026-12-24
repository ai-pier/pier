import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost, PluginResourceAction } from '@ai-pier/core/plugin';
import { CronEngine } from './engine.ts';
import { registerCronHandoverRebind } from './handover-rebind.ts';
import {
  cronKinds,
  cronLimits,
  cronMisfirePolicies,
  cronTargetModes,
  type CreateCronJobInput,
  type CronJob,
  type CronJobKind,
  type CronPluginOptions,
  type UpdateCronJobInput,
} from './model.ts';
import { getDefaultTimezone } from './schedule.ts';
import { PostgresCronStore } from './store-postgres.ts';
import type { CronStoreLike } from './store-types.ts';
import { CronStore } from './store.ts';
import { cronTools } from './tools.ts';

const idParamSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 128 },
  },
};

const listQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: { type: 'string', enum: ['0', '1', 'true', 'false'] },
    sessionId: { type: 'string', minLength: 1, maxLength: cronLimits.maxSessionIdChars },
    kind: { type: 'string', enum: [...cronKinds] },
  },
};

const runsQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
  },
};

const nullableString = (maxLength: number) => ({
  anyOf: [{ type: 'null' }, { type: 'string', maxLength }],
});

const createBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'kind', 'targetMode', 'prompt'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: cronLimits.maxNameChars },
    enabled: { type: 'boolean' },
    kind: { type: 'string', enum: [...cronKinds] },
    cron: nullableString(cronLimits.maxCronExprChars),
    runAt: nullableString(64),
    timezone: { type: 'string', maxLength: cronLimits.maxTimezoneChars },
    targetMode: { type: 'string', enum: [...cronTargetModes] },
    sessionId: nullableString(cronLimits.maxSessionIdChars),
    agent: nullableString(64),
    cwd: nullableString(cronLimits.maxCwdChars),
    deviceId: nullableString(cronLimits.maxDeviceIdChars),
    prompt: { type: 'string', minLength: 1, maxLength: cronLimits.maxPromptChars },
    permissionMode: nullableString(cronLimits.maxPermissionModeChars),
    maxRuns: {
      anyOf: [{ type: 'null' }, { type: 'integer', minimum: 1, maximum: cronLimits.maxRunsValue }],
    },
    misfirePolicy: { type: 'string', enum: [...cronMisfirePolicies] },
  },
};

const updateBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: cronLimits.maxNameChars },
    enabled: { type: 'boolean' },
    kind: { type: 'string', enum: [...cronKinds] },
    cron: nullableString(cronLimits.maxCronExprChars),
    runAt: nullableString(64),
    timezone: { type: 'string', maxLength: cronLimits.maxTimezoneChars },
    targetMode: { type: 'string', enum: [...cronTargetModes] },
    sessionId: nullableString(cronLimits.maxSessionIdChars),
    agent: nullableString(64),
    cwd: nullableString(cronLimits.maxCwdChars),
    deviceId: nullableString(cronLimits.maxDeviceIdChars),
    prompt: { type: 'string', minLength: 1, maxLength: cronLimits.maxPromptChars },
    permissionMode: nullableString(cronLimits.maxPermissionModeChars),
    maxRuns: {
      anyOf: [{ type: 'null' }, { type: 'integer', minimum: 1, maximum: cronLimits.maxRunsValue }],
    },
    misfirePolicy: { type: 'string', enum: [...cronMisfirePolicies] },
  },
};

function parseBoolParam(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  return raw === '1' || raw === 'true';
}

function resolveOptions(host: PierPluginServerHost, direct: CronPluginOptions): CronPluginOptions {
  const fromHost = host.options as Partial<CronPluginOptions>;
  return {
    ...fromHost,
    ...direct,
  };
}

export async function registerCronServer(
  host: PierPluginServerHost,
  directOptions: CronPluginOptions = {},
): Promise<{
  store: CronStoreLike;
  engine: CronEngine;
  close(): Promise<void>;
}> {
  const options = resolveOptions(host, directOptions);
  let store: CronStoreLike;
  if (host.database) {
    const pgStore = new PostgresCronStore(host.database);
    await pgStore.init();
    store = pgStore;
  } else {
    store = new CronStore(host.stateDir, { dataDir: options.dataDir });
  }
  const engine = new CronEngine(store, host, options);
  const handoverRebind = registerCronHandoverRebind({
    store,
    host,
    now: options.now,
    async onRebound() {
      await engine.armTimer();
      host.notifyWorkspaceChange();
    },
  });

  async function requireAuthenticatedPrincipal(req: FastifyRequest) {
    const principal = host.getRequestPrincipal(req);
    if (!principal) {
      throw new PierError('forbidden', 'Cron automation requires an authenticated user.', 403);
    }
    return principal;
  }

  async function assertJobAccess(
    req: FastifyRequest,
    action: PluginResourceAction,
    job: CronJob,
  ): Promise<void> {
    const principal = await requireAuthenticatedPrincipal(req);
    if (principal.role === 'admin') return;
    const allowed = await host.authorizeResource(req, action, {
      type: 'cron-job',
      id: job.id,
      ...(job.ownerId ? { ownerId: job.ownerId } : {}),
    });
    if (!allowed) {
      throw new PierError('cron_access_denied', 'Not authorized to access this cron job.', 403);
    }
  }

  async function assertTargetAccess(
    req: FastifyRequest,
    target: {
      targetMode: 'existing-session' | 'new-session';
      sessionId?: string | null;
      deviceId?: string | null;
    },
  ): Promise<void> {
    const principal = await requireAuthenticatedPrincipal(req);
    if (principal.role === 'admin') return;
    if (target.targetMode === 'existing-session') {
      const sid = target.sessionId?.trim();
      if (sid) {
        const ok = await host.authorizeSession(req, 'reply', sid);
        if (!ok) {
          throw new PierError(
            'session_access_denied',
            'Not authorized to schedule messages to this session.',
            403,
          );
        }
      }
      return;
    }
    const devId = target.deviceId?.trim();
    if (!devId) {
      throw new PierError(
        'device_access_denied',
        'Non-admin users must specify an owned deviceId for new-session cron jobs.',
        403,
      );
    }
    const devices = await host.listDevices({ request: req });
    const matched = devices.find((d) => d.id === devId);
    if (!matched || (matched.ownerId && matched.ownerId !== principal.id)) {
      throw new PierError(
        'device_access_denied',
        'Not authorized to schedule new sessions on the specified device.',
        403,
      );
    }
  }

  for (const tool of cronTools) {
    host.registerAgentTool(tool);
  }

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      api.get<{ Querystring: { enabled?: string; sessionId?: string; kind?: CronJobKind } }>(
        '/plugins/cron/jobs',
        { schema: { querystring: listQuerySchema } },
        async (req) => {
          const principal = await requireAuthenticatedPrincipal(req);
          const allJobs = await store.listJobs({
            enabled: parseBoolParam(req.query.enabled),
            sessionId: req.query.sessionId,
            kind: req.query.kind,
          });
          const jobs: CronJob[] = [];
          if (principal.role === 'admin') {
            jobs.push(...allJobs);
          } else {
            for (const job of allJobs) {
              const allowed = await host.authorizeResource(req, 'read', {
                type: 'cron-job',
                id: job.id,
                ...(job.ownerId ? { ownerId: job.ownerId } : {}),
              });
              if (allowed) jobs.push(job);
            }
          }
          return {
            jobs,
            serverTime: new Date((options.now ?? Date.now)()).toISOString(),
            defaultTimezone: getDefaultTimezone(),
          };
        },
      );

      api.post<{ Body: CreateCronJobInput }>(
        '/plugins/cron/jobs',
        { schema: { body: createBodySchema } },
        async (req, reply: FastifyReply) => {
          const principal = await requireAuthenticatedPrincipal(req);
          if (principal.role !== 'admin') {
            const allowed = await host.authorizeResource(req, 'write', {
              type: 'cron-job',
              id: 'new',
              ownerId: principal.id,
            });
            if (!allowed) {
              throw new PierError('cron_access_denied', 'Not authorized to create cron jobs.', 403);
            }
          }
          await assertTargetAccess(req, {
            targetMode: req.body.targetMode,
            sessionId: req.body.sessionId,
            deviceId: req.body.deviceId,
          });
          const ownerId = principal.role === 'user' ? principal.id : null;
          const job = await engine.createJob(req.body, ownerId);
          return reply.code(201).send({ job });
        },
      );

      api.get<{ Params: { id: string } }>(
        '/plugins/cron/jobs/:id',
        { schema: { params: idParamSchema } },
        async (req) => {
          const job = await store.requireJob(req.params.id);
          await assertJobAccess(req, 'read', job);
          return { job };
        },
      );

      api.patch<{ Params: { id: string }; Body: UpdateCronJobInput }>(
        '/plugins/cron/jobs/:id',
        { schema: { params: idParamSchema, body: updateBodySchema } },
        async (req) => {
          const existing = await store.requireJob(req.params.id);
          await assertJobAccess(req, 'write', existing);
          const nextTargetMode = req.body.targetMode ?? existing.targetMode;
          if (
            req.body.targetMode !== undefined ||
            req.body.sessionId !== undefined ||
            req.body.deviceId !== undefined
          ) {
            await assertTargetAccess(req, {
              targetMode: nextTargetMode,
              sessionId: req.body.sessionId !== undefined ? req.body.sessionId : existing.sessionId,
              deviceId: req.body.deviceId !== undefined ? req.body.deviceId : existing.deviceId,
            });
          }
          const job = await engine.updateJob(req.params.id, req.body);
          return { job };
        },
      );

      api.delete<{ Params: { id: string } }>(
        '/plugins/cron/jobs/:id',
        { schema: { params: idParamSchema } },
        async (req) => {
          const existing = await store.requireJob(req.params.id);
          await assertJobAccess(req, 'manage', existing);
          const deleted = await engine.deleteJob(req.params.id);
          return { deleted, id: req.params.id };
        },
      );

      api.post<{ Params: { id: string } }>(
        '/plugins/cron/jobs/:id/run',
        { schema: { params: idParamSchema } },
        async (req) => {
          const existing = await store.requireJob(req.params.id);
          await assertJobAccess(req, 'write', existing);
          return engine.runJobNow(req.params.id);
        },
      );

      api.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
        '/plugins/cron/jobs/:id/runs',
        { schema: { params: idParamSchema, querystring: runsQuerySchema } },
        async (req) => {
          const existing = await store.requireJob(req.params.id);
          await assertJobAccess(req, 'read', existing);
          const limit = req.query.limit ? Number(req.query.limit) : cronLimits.defaultHistoryLimit;
          const runs = await store.listRuns(req.params.id, limit);
          return { jobId: req.params.id, runs };
        },
      );
    },
    { allowUserPrincipals: true },
  );

  await engine.start();

  return {
    store,
    engine,
    async close() {
      await handoverRebind.close();
      await engine.close();
    },
  };
}
