import type { FastifyInstance } from 'fastify';
import type { CaptainService } from '../service.ts';

export function registerCaptainProjectionRoutes(
  api: FastifyInstance,
  service: CaptainService,
): void {
  api.get<{ Querystring: { captainId?: string; limit?: string } }>(
    '/plugins/captain/projection',
    async (req) => {
      const limit = req.query.limit ? Number.parseInt(req.query.limit, 10) : 20;
      return service.getProjection(req, {
        ...(req.query.captainId && { captainId: req.query.captainId }),
        limit: Number.isFinite(limit) ? limit : 20,
      });
    },
  );
}
