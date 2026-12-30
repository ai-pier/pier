import { progressDelta, scanProgress, type ProgressReviews } from '../progress-verification.ts';
import { distillInput } from '../tools-handover.ts';
import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { executeCoordinatorHandover } from '../handover.ts';
import { assertSessionGroupable } from '../session-protection.ts';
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
  reviews: ProgressReviews = new Map(),
) {
  api.get<{ Params: { matterId: string } }>(
    '/matters/:matterId/progress',
    { schema: { params: matterIdParams } },
    async (req) => {
      assertNoMatterGrant(req);
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'read', matter);
      return progressDelta(await scanProgress(host, store, matter, undefined, req));
    },
  );
  api.post<{ Params: { matterId: string }; Body: unknown }>(
    '/matters/:matterId/distill',
    { schema: { params: matterIdParams } },
    async (req) => {
      assertNoMatterGrant(req);
      const input = distillInput.safeParse(req.body);
      if (!input.success || input.data.matterId !== req.params.matterId)
        throw new PierError('invalid_request', '精馏提交格式或目标事项无效。', 400);
      const matter = await store.requireMatter(req.params.matterId);
      await assertMatterAccess(req, 'write', matter);
      const review = reviews.get(input.data.reviewId);
      if (!review || review.matterId !== matter.id)
        throw new PierError('distill_expired', '精馏请求不存在或已过期。', 409);
      const caller = host.getTrustedCallerSession?.(req) ?? host.getMcpCaller?.(req);
      if (
        (caller?.sessionId && caller.sessionId !== review.fromSessionId) ||
        !(await host.authorizeSession(req, 'reply', review.fromSessionId))
      )
        throw new PierError('distill_forbidden', '仅本次换班的主控可提交。', 403);
      const binding = await store.getBinding(review.fromSessionId, matter.id);
      if (
        binding?.role !== 'coordinator' ||
        binding.workState !== 'active' ||
        reviews.get(input.data.reviewId) !== review
      )
        throw new PierError('distill_stale', '主控身份或精馏请求已变化。', 409);
      review.submit(input.data);
      return { accepted: true };
    },
  );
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
      await assertSessionGroupable(host, parsed.data.toSessionId);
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
