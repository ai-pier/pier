import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { filterAuthorizedRoutes, loadRequestAclContext } from '../acl-filter.ts';
import { resolveOwnerId } from '../identity.ts';
import { resolveChoiceBodySchema } from '../schemas.ts';
import type { CaptainService } from '../service.ts';
import { evaluateCaptainScope } from '../scope.ts';

export function registerCaptainRoutingRoutes(api: FastifyInstance, service: CaptainService): void {
  api.get<{ Querystring: { captainId?: string; limit?: string } }>(
    '/plugins/captain/routes',
    async (req) => {
      const workspaceId = service.host.workspace().id;
      const ownerId = resolveOwnerId(service.host, req);
      const captains = await service.store.listCaptains({ workspaceId, ownerId });
      const captainById = new Map(captains.map((c) => [c.id, c]));
      if (req.query.captainId && !captainById.has(req.query.captainId)) {
        throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
      }
      const limit = req.query.limit
        ? Math.max(1, Math.min(200, Number(req.query.limit) || 50))
        : 50;
      const rawRoutes = await service.store.listRoutes({
        ...(req.query.captainId && { captainId: req.query.captainId }),
        limit,
      });
      // Re-verify live Matter ACL, Session ACL, and scope isolation on read boundary.
      const acl = await loadRequestAclContext(service.host, req);
      const routes = await filterAuthorizedRoutes({
        acl,
        captainById,
        routes: rawRoutes,
      });
      return { routes };
    },
  );

  api.get<{ Querystring: { captainId?: string; state?: string } }>(
    '/plugins/captain/choices',
    async (req) => {
      const workspaceId = service.host.workspace().id;
      const ownerId = resolveOwnerId(service.host, req);
      const captains = await service.store.listCaptains({ workspaceId, ownerId });
      const captainById = new Map(captains.map((c) => [c.id, c]));
      if (req.query.captainId && !captainById.has(req.query.captainId)) {
        throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
      }
      const choices = await service.store.listChoices({
        ...(req.query.captainId && { captainId: req.query.captainId }),
        ...(req.query.state && {
          state: req.query.state as 'pending' | 'claimed' | 'resolved' | 'cancelled' | 'expired',
        }),
      });
      const acl = await loadRequestAclContext(service.host, req);
      const visible = choices
        .filter((c) => captainById.has(c.captainId))
        .map((c) => {
          const cap = captainById.get(c.captainId)!;
          return {
            ...c,
            options: c.options.filter((opt) => {
              if (!opt.matterId) return true;
              const ancestors = acl.ancestorIdsByMatter.get(opt.matterId) ?? [];
              if (
                !evaluateCaptainScope(cap.scope, opt.matterId, ancestors, cap.scopeCorrupted)
                  .visibleDownstream
              ) {
                return false;
              }
              return !acl.topologyAvailable || acl.authorizedMatterIds.has(opt.matterId);
            }),
          };
        });
      return { choices: visible };
    },
  );

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/choices/:id/resolve',
    async (req) => {
      const parsed = resolveChoiceBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '确认选择参数无效。', 400);
      }
      return service.routing.resolveChoice(req, req.params.id, parsed.data);
    },
  );
}
