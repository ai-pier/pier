import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { filterAuthorizedInboxItems, loadRequestAclContext } from '../acl-filter.ts';
import { resolveOwnerId } from '../identity.ts';
import type { CaptainInboxState } from '../model.ts';
import {
  captainInboxStateSchema,
  decideInboxBodySchema,
  dismissInboxBodySchema,
  learnProgressBodySchema,
  replyInboxBodySchema,
  snoozeInboxBodySchema,
} from '../schemas.ts';
import type { CaptainService } from '../service.ts';
import { isActionableOpenDecision } from '../triage-pipeline.ts';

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
      let state: CaptainInboxState | undefined;
      if (req.query.state !== undefined) {
        const parsedState = captainInboxStateSchema.safeParse(req.query.state);
        if (!parsedState.success) {
          throw new PierError('invalid_request', '收件箱状态过滤参数无效。', 400);
        }
        state = parsedState.data;
      }
      if (!state || state === 'open') {
        await service.reconciler.ensureRecentlyReconciled().catch((error) => {
          console.warn(
            '[pier.captain] Inbox open reconciliation degraded:',
            error instanceof Error ? error.message : String(error),
          );
        });
      }
      const rawItems = await service.store.listInboxItems({
        ownerId,
        ...(req.query.captainId && { captainId: req.query.captainId }),
        ...(state && { state }),
        ...(state === 'open' && { verdict: 'decision' }),
        limit,
      });
      // Re-verify live Matter ACL, Session ACL, and scope isolation on every read boundary.
      const acl = await loadRequestAclContext(service.host, req);
      const authorized = await filterAuthorizedInboxItems({
        acl,
        captainById,
        items: rawItems,
      });
      const items = authorized.filter(
        (item) => item.state !== 'open' || isActionableOpenDecision(item),
      );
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
    '/plugins/captain/inbox/:id/decide',
    async (req) => {
      const parsed = decideInboxBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError('invalid_request', '决策拍板参数无效。', 400);
      }
      return service.inbox.decideItem(req, req.params.id, parsed.data);
    },
  );

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/inbox/:id/learn-progress',
    async (req) => {
      const parsed = learnProgressBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError('invalid_request', '学习归档策略参数无效。', 400);
      }
      return service.inbox.learnProgressFromItem(req, req.params.id, parsed.data);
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
      const item = await service.inbox.dismissItem(
        req,
        req.params.id,
        parsed.data.expectedVersion,
        parsed.data.reason,
      );
      return { item };
    },
  );
}
