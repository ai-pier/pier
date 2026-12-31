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
} from './model.ts';
import { allCoordinatorScenarios } from './scenarios/registry.ts';
import { EvalStore } from './store-sqlite.ts';
import { evalTools } from './tools.ts';
import { allWorkerSandboxes } from './workers/worker-runner.ts';

function resolveOptions(host: PierPluginServerHost, direct: EvalPluginOptions): EvalPluginOptions {
  const fromHost = host.options as Partial<EvalPluginOptions>;
  return { ...fromHost, ...direct };
}

function createDispatchTarget(
  host: PierPluginServerHost,
  req: FastifyRequest,
): DispatchSettingsTarget | undefined {
  if (host.workspace().sessionGroupingPluginId !== 'matters') return undefined;
  const subject = host.captureSubject(req);
  if (!subject) {
    throw new PierError('forbidden', 'A workspace identity is required to apply profiles.', 403);
  }
  const origin = host.getMcpCaller?.(req) ? 'automation' : 'human';
  return {
    preview: (payload) =>
      host.requestAs(subject, {
        method: 'POST',
        url: '/api/matters/dispatch-presets/preview',
        origin,
        payload,
      }),
    apply: (payload) =>
      host.requestAs(subject, {
        method: 'POST',
        url: '/api/matters/dispatch-presets/apply',
        origin,
        payload,
      }),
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
          'Set confirm: true to apply profiles, enable role assignments and activate saved Pilot Mode settings.',
          400,
        );
      }
      const applied = await engine.applyRecommendedProfile({
        ownerId: principal.id,
        runId: run.id,
        tier: body.tier,
        confirm: true,
        preserveExisting: body.preserveExisting !== false,
        dispatchTarget: createDispatchTarget(host, req),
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
