import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost, PluginResourceAction } from '@ai-pier/core/plugin';
import { EvalEngine } from './engine.ts';
import {
  evalPresetDefinitions,
  startEvalRunInputSchema,
  type DispatchSettingsTarget,
  type EvalPluginOptions,
  type EvalRunRecord,
  type MattersCompatibleDispatchProfiles,
} from './model.ts';
import { allCoordinatorScenarios } from './scenarios/registry.ts';
import { EvalStore } from './store-sqlite.ts';
import { evalTools } from './tools.ts';
import { allWorkerSandboxes } from './workers/worker-runner.ts';

function resolveOptions(host: PierPluginServerHost, direct: EvalPluginOptions): EvalPluginOptions {
  const fromHost = host.options as Partial<EvalPluginOptions>;
  return { ...fromHost, ...direct };
}

/**
 * Plugin-isolated runtime probe for applying dispatchProfiles without importing
 * any sibling plugin. Probes local daemon `/api/matters/settings` using the caller's
 * authorization header; honestly reports unavailable when not installed.
 */
function createLoopbackDispatchTarget(
  host: PierPluginServerHost,
  req: FastifyRequest,
): DispatchSettingsTarget {
  const origin = host.daemonOrigin?.();
  const authHeader =
    typeof req.headers.authorization === 'string' && req.headers.authorization.trim()
      ? req.headers.authorization
      : undefined;
  const cookieHeader =
    typeof req.headers.cookie === 'string' && req.headers.cookie.trim()
      ? req.headers.cookie
      : undefined;

  const buildForwardHeaders = (withJson = false): Record<string, string> => ({
    ...(authHeader ? { authorization: authHeader } : {}),
    ...(cookieHeader ? { cookie: cookieHeader } : {}),
    ...(withJson ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async readCurrentProfiles() {
      if (!origin || (!authHeader && !cookieHeader)) return { available: false };
      try {
        const res = await fetch(`${origin}/api/matters/settings`, {
          method: 'GET',
          headers: buildForwardHeaders(false),
        });
        if (!res.ok) return { available: false };
        const data = (await res.json()) as {
          enabled?: boolean;
          dispatchProfiles?: MattersCompatibleDispatchProfiles;
        };
        return {
          available: true,
          enabled: data.enabled,
          dispatchProfiles: data.dispatchProfiles ?? {},
        };
      } catch {
        return { available: false };
      }
    },
    async patchDispatchProfiles(dispatchProfiles) {
      if (!origin || (!authHeader && !cookieHeader)) return { applied: false };
      const res = await fetch(`${origin}/api/matters/settings`, {
        method: 'PATCH',
        headers: buildForwardHeaders(true),
        body: JSON.stringify({ enabled: true, dispatchProfiles }),
      });
      return { applied: res.ok };
    },
  };
}

export async function registerEvalServer(
  host: PierPluginServerHost,
  directOptions: EvalPluginOptions = {},
): Promise<{
  store: EvalStore;
  engine: EvalEngine;
  close(): Promise<void>;
}> {
  const options = resolveOptions(host, directOptions);
  const store = new EvalStore(host.stateDir, { dataDir: options.dataDir });
  const engine = new EvalEngine(store, host, options);
  engine.recoverInterruptedRuns();

  async function requirePrincipal(req: FastifyRequest) {
    const principal = host.getRequestPrincipal(req);
    if (!principal) {
      throw new PierError('forbidden', 'Evaluation workbench requires an authenticated user.', 403);
    }
    return principal;
  }

  async function assertRunAccess(
    req: FastifyRequest,
    action: PluginResourceAction,
    run: EvalRunRecord,
  ): Promise<void> {
    const principal = await requirePrincipal(req);
    if (principal.role === 'admin' || run.ownerId === principal.id) return;
    const allowed = await host.authorizeResource(req, action, {
      type: 'eval-run',
      id: run.id,
      ownerId: run.ownerId,
    });
    if (!allowed) {
      throw new PierError('forbidden', 'Not authorized to access this evaluation run.', 403);
    }
  }

  for (const tool of evalTools) {
    host.registerAgentTool(tool);
  }

  host.registerRoutes((rawApi) => {
    const api = rawApi as FastifyInstance;

    api.get('/plugins/eval/presets', async (req) => {
      await requirePrincipal(req);
      return {
        presets: Object.values(evalPresetDefinitions),
        coordinatorScenarios: allCoordinatorScenarios.map((s) => ({
          code: s.code,
          id: s.id,
          track: s.track,
          title: s.title,
          summary: s.summary,
        })),
        workerTracks: allWorkerSandboxes.map((w) => ({
          code: w.code,
          role: w.role,
          title: w.title,
          summary: w.summary,
        })),
      };
    });

    api.get('/plugins/eval/providers', async (req) => {
      await requirePrincipal(req);
      return { providers: engine.listDiscoveredProviders() };
    });

    api.get<{ Querystring: { limit?: string } }>('/plugins/eval/runs', async (req) => {
      const principal = await requirePrincipal(req);
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      const runs = store.listRuns({
        ownerId: principal.role === 'admin' ? undefined : principal.id,
        limit: Number.isFinite(limit) ? limit : 30,
      });
      return { runs };
    });

    api.post('/plugins/eval/runs', async (req, reply) => {
      const principal = await requirePrincipal(req);
      const parsed = startEvalRunInputSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', parsed.error.message, 400);
      }
      const run = engine.startRun(principal.id, parsed.data);
      reply.code(201);
      return { run };
    });

    api.get<{ Params: { id: string } }>('/plugins/eval/runs/:id', async (req) => {
      const run = store.getRun(req.params.id);
      if (!run) throw new PierError('not_found', `Eval run not found: ${req.params.id}`, 404);
      await assertRunAccess(req, 'read', run);
      return { run, units: store.listUnits(run.id) };
    });

    api.post<{ Params: { id: string } }>('/plugins/eval/runs/:id/start', async (req) => {
      const run = store.getRun(req.params.id);
      if (!run) throw new PierError('not_found', `Eval run not found: ${req.params.id}`, 404);
      await assertRunAccess(req, 'write', run);
      const started = engine.triggerRun(run.id);
      return { run: started ?? run };
    });

    api.post<{ Params: { id: string } }>('/plugins/eval/runs/:id/cancel', async (req) => {
      const run = store.getRun(req.params.id);
      if (!run) throw new PierError('not_found', `Eval run not found: ${req.params.id}`, 404);
      await assertRunAccess(req, 'write', run);
      const cancelled = engine.cancelRun(run.id);
      return { run: cancelled ?? run };
    });

    api.get<{ Params: { id: string } }>('/plugins/eval/runs/:id/report', async (req) => {
      const run = store.getRun(req.params.id);
      if (!run) throw new PierError('not_found', `Eval run not found: ${req.params.id}`, 404);
      await assertRunAccess(req, 'read', run);
      const report = engine.getReport(run.id);
      if (!report) throw new PierError('not_found', `Report not available: ${run.id}`, 404);
      return { report };
    });

    api.post<{
      Params: { id: string };
      Body: {
        tier?: 'cost_efficient' | 'high_performance';
        confirm?: boolean;
        preserveExisting?: boolean;
      };
    }>('/plugins/eval/runs/:id/apply-profiles', async (req) => {
      const principal = await requirePrincipal(req);
      const run = store.getRun(req.params.id);
      if (!run) throw new PierError('not_found', `Eval run not found: ${req.params.id}`, 404);
      await assertRunAccess(req, 'write', run);
      const body = req.body ?? {};
      if (body.tier !== 'cost_efficient' && body.tier !== 'high_performance') {
        throw new PierError(
          'invalid_request',
          'tier must be "cost_efficient" or "high_performance"',
          400,
        );
      }
      if (body.confirm !== true) {
        throw new PierError(
          'confirmation_required',
          'Explicit confirmation (confirm: true) is required before applying dispatchProfiles.',
          400,
        );
      }
      const dispatchTarget = options.dispatchTarget ?? createLoopbackDispatchTarget(host, req);
      const applied = await engine.applyRecommendedProfile({
        ownerId: principal.id,
        runId: run.id,
        tier: body.tier,
        confirm: true,
        preserveExisting: body.preserveExisting !== false,
        dispatchTarget,
      });
      return { applied };
    });

    api.get('/plugins/eval/applied-profiles', async (req) => {
      const principal = await requirePrincipal(req);
      const history = store.listAppliedProfiles(
        principal.role === 'admin' ? undefined : principal.id,
      );
      return { history };
    });
  });

  return {
    store,
    engine,
    async close() {
      await engine.close();
      store.close();
    },
  };
}
