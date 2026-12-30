import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { resolveOwnerId } from '../identity.ts';
import type { CaptainInboxState } from '../model.ts';
import { dismissInboxBodySchema, replyInboxBodySchema, snoozeInboxBodySchema } from '../schemas.ts';
import { evaluateCaptainScope } from '../scope.ts';
import type { CaptainService } from '../service.ts';

export function registerCaptainInboxRoutes(api: FastifyInstance, service: CaptainService): void {
  api.get<{ Querystring: { captainId?: string; state?: string; limit?: string } }>(
    '/plugins/captain/inbox',
    async (req) => {
      const workspaceId = service.host.workspace().id;
      const ownerId = resolveOwnerId(service.host, req);
      const captains = await service.store.listCaptains({ workspaceId, ownerId });
      const captainById = new Map(captains.map((c) => [c.id, c]));
      if (req.query.captainId && !captainById.has(req.query.captainId)) {
        throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
      }
      const limit = req.query.limit
        ? Math.max(1, Math.min(200, Number(req.query.limit) || 100))
        : 100;
      const state = req.query.state as CaptainInboxState | undefined;
      const rawItems = await service.store.listInboxItems({
        ownerId,
        ...(req.query.captainId && { captainId: req.query.captainId }),
        ...(state && { state }),
        limit,
      });
      // Re-filter isolated matters on read boundary.
      const items = rawItems.filter((item) => {
        const cap = captainById.get(item.captainId);
        if (!cap || cap.scopeCorrupted) return false;
        const decision = evaluateCaptainScope(cap.scope, item.matterId, [], cap.scopeCorrupted);
        if (decision.isolated) return false;
        if (item.state === 'open' && decision.muted) return false;
        return true;
      });
      return { items };
    },
  );

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/inbox/:id/reply',
    async (req) => {
      const parsed = replyInboxBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '原地回复参数无效。', 400);
      }
      return service.inbox.replyToItem(req, req.params.id, parsed.data);
    },
  );

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/inbox/:id/snooze',
    async (req) => {
      const parsed = snoozeInboxBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '暂缓参数无效。', 400);
      }
      const item = await service.inbox.snoozeItem(req, req.params.id, parsed.data);
      return { item };
    },
  );

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/inbox/:id/dismiss',
    async (req) => {
      const parsed = dismissInboxBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '忽略参数无效。', 400);
      }
      const item = await service.inbox.dismissItem(req, req.params.id, parsed.data.expectedVersion);
      return { item };
    },
  );
}
