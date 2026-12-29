import { PierError } from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Grouping } from '../grouping.ts';
import { COORDINATOR_WORKFLOW } from '../prompts.ts';
import { intakeRouteSchema } from '../model.ts';
import type { MatterRouteContext } from './context.ts';

const add = z.strictObject({ path: z.string().min(1).max(4096) });
const remove = z.strictObject({ rootKey: z.string().min(1).max(4096) });
const candidates = z.strictObject({
  intakeId: z.string().min(1).max(300).optional(),
  projectPaths: z.union([z.string(), z.array(z.string()).max(12)]).optional(),
});
const route = intakeRouteSchema.extend({ intakeId: z.uuid() });
function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new PierError('invalid_request', '请检查目录或归组参数。', 400);
  return result.data;
}

export function registerGroupingRoutes(
  api: FastifyInstance,
  { host, store, assertNoMatterGrant }: MatterRouteContext,
  grouping: Grouping,
) {
  function admin(req: unknown) {
    assertNoMatterGrant(req);
    if (host.getRequestPrincipal(req)?.role !== 'admin')
      throw new PierError('forbidden', '仅管理员可管理项目目录和自动归组。', 403);
  }
  async function enabled(req: unknown) {
    admin(req);
    const exp = await store.getExperimentalSettings();
    if (!exp.enabled || !exp.autoGroupEnabled)
      throw new PierError('experimental_disabled', '领航模式未开启。', 409);
  }
  type Root = { Params: { matterId: string } };
  type Session = { Params: { sessionId: string } };
  const roots = '/matters/:matterId/roots';
  const session = '/matters/sessions/:sessionId/intake';
  api.get<Root>(roots, async (req) => {
    admin(req);
    await store.requireMatter(req.params.matterId);
    return { roots: await store.listProjectRoots(req.params.matterId) };
  });
  api.post<Root>(roots, async (req) => {
    admin(req);
    const root = await grouping.addRoot(req.params.matterId, parse(add, req.body).path);
    host.notifyWorkspaceChange();
    return root;
  });
  api.delete<Root>(roots, async (req) => {
    admin(req);
    await store.requireMatter(req.params.matterId);
    const deleted = await store.removeProjectRoot(
      req.params.matterId,
      parse(remove, req.body ?? req.query).rootKey,
    );
    host.notifyWorkspaceChange();
    return { deleted };
  });
  api.get('/matters/intake/guidance', async (req) => {
    await enabled(req);
    return {
      instruction:
        '按需采用以下协作流程，遵守当前主控行为要求和权限限制。\n' + COORDINATOR_WORKFLOW,
    };
  });
  api.get('/matters/intake/candidates', async (req) => {
    await enabled(req);
    const { intakeId, projectPaths } = parse(candidates, req.query);
    const caller = host.getMcpCaller?.(req);
    const ref = intakeId ?? caller?.sessionId ?? caller?.requestId;
    if (!ref) throw new PierError('invalid_request', '请提供主控入口 ID 或已核实的会话 ID。', 400);
    return grouping.candidates(ref, {
      caller,
      projectPaths: typeof projectPaths === 'string' ? [projectPaths] : projectPaths,
    });
  });
  api.post('/matters/intake/route', async (req) => {
    await enabled(req);
    const input = parse(route, req.body);
    return grouping.route(input.intakeId, input, {
      hasMcp: Boolean(host.getMcpCaller?.(req)),
      caller: host.getMcpCaller?.(req),
    });
  });
  api.get<Session>(session, async (req) => {
    await enabled(req);
    return grouping.show(req.params.sessionId);
  });
  api.post<Session>(session + '/apply', async (req) => {
    await enabled(req);
    return grouping.apply(req.params.sessionId, req.body);
  });
  for (const action of ['dismiss', 'undo'] as const) {
    api.post<Session>(session + '/' + action, async (req) => {
      await enabled(req);
      const ref = parse(
        z.strictObject({ intakeId: z.uuid().optional(), expectedVersion: z.string().optional() }),
        req.body ?? {},
      );
      return grouping[action](req.params.sessionId, ref);
    });
  }
}
