import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { executeCoordinatorHandover } from '../handover.ts';
import { handoverCoordinatorRequestSchema } from '../handover-types.ts';
import type { MatterRouteContext } from './context.ts';
import { matterIdParams } from './schemas.ts';

export function registerHandoverRoute(
  api: FastifyInstance,
  {
    host,
    store,
    engine,
    assertMatterAccess,
    assertNoMatterGrant,
    buildEffectiveMemoryForRequest,
  }: MatterRouteContext,
) {
  api.post<{
    Params: { matterId: string };
    Body: unknown;
  }>(
    '/matters/:matterId/handover',
    {
      schema: {
        params: matterIdParams,
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const parsed = handoverCoordinatorRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        throw new PierError(
          'invalid_request',
          first?.message ? `交接参数无效：${first.message}` : '交接参数无效。',
          400,
        );
      }
      const { matterId } = req.params;
      const matter = await store.requireMatter(matterId);
      await assertMatterAccess(req, 'write', matter);

      const existingTarget = await store.getBinding(parsed.data.toSessionId);
      if (existingTarget && existingTarget.matterId !== matterId) {
        const previousMatter = await store.getMatter(existingTarget.matterId);
        if (previousMatter) await assertMatterAccess(req, 'write', previousMatter);
      }

      return executeCoordinatorHandover(
        {
          store,
          host,
          wake: engine,
          loadEffectiveMemory: (id) => buildEffectiveMemoryForRequest(id, req),
        },
        matterId,
        parsed.data,
      );
    },
  );
}
