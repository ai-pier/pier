import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { filterAuthorizedInboxItems, loadRequestAclContext } from '../acl-filter.ts';
import { captureRecoverableSubject, resolveOwnerId } from '../identity.ts';
import type { CaptainInboxItem, CaptainInboxState, CaptainInstance } from '../model.ts';
import {
  captainInboxStateSchema,
  decideInboxBodySchema,
  dismissInboxBodySchema,
  learnProgressBodySchema,
  replyInboxBodySchema,
  snoozeInboxBodySchema,
} from '../schemas.ts';
import {
  captainInboxBatchHttpBodySchema,
  captainInboxHandoffHttpBodySchema,
  reopenInboxBodySchema,
} from '../schemas-inbox-governance.ts';
import { getFullInboxItemDetailForActor } from '../inbox-detail-loader.ts';
import type { CaptainService } from '../service.ts';
import {
  captainInboxCreateHttpBodySchema,
  createCaptainSelfInboxItemForActor,
} from '../service-inbox-create.ts';
import { executeCaptainInboxBatch, handoffInboxItemForActor } from '../tools-inbox-actions.ts';
import { reopenInboxItemForActor } from '../tools-inbox.ts';
import { isActionableOpenDecision } from '../triage-pipeline.ts';

async function loadOwnedItemAndCaptain(
  service: CaptainService,
  req: unknown,
  itemId: string,
): Promise<{
  ownerId: string;
  captain: CaptainInstance;
  item: CaptainInboxItem;
}> {
  const ownerId = resolveOwnerId(service.host, req);
  const item = await service.store.getInboxItem(itemId);
  if (!item || item.ownerId !== ownerId) {
    throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
  }
  const captain = await service.store.getCaptain(
    service.host.workspace().id,
    ownerId,
    item.captainId,
  );
  if (!captain) {
    throw new PierError('forbidden', '无权访问该待拍板条目。', 403);
  }
  return { ownerId, captain, item };
}

export function registerCaptainInboxRoutes(api: FastifyInstance, service: CaptainService): void {
  api.get<{
    Querystring: { captainId?: string; matterId?: string; state?: string; limit?: string };
  }>('/plugins/captain/inbox', async (req) => {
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
    const matterId = req.query.matterId?.trim() || undefined;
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
      limit: matterId ? 200 : limit,
    });
    const scopedRawItems = matterId
      ? rawItems.filter((item) => item.matterId === matterId)
      : rawItems;
    // Re-verify live Matter ACL, Session ACL, and scope isolation on every read boundary.
    const acl = await loadRequestAclContext(service.host, req);
    const authorized = await filterAuthorizedInboxItems({
      acl,
      captainById,
      items: scopedRawItems,
    });
    const items = authorized
      .filter((item) => item.state !== 'open' || isActionableOpenDecision(item))
      .slice(0, limit);
    return { items };
  });

  api.post<{ Body: unknown }>('/plugins/captain/inbox', async (req) => {
    const parsed = captainInboxCreateHttpBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `创建待我处理卡片参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const workspaceId = service.host.workspace().id;
    const ownerId = resolveOwnerId(service.host, req);
    const subject = captureRecoverableSubject(service.host, req);
    const [captains, pref] = await Promise.all([
      service.store.listCaptains({ workspaceId, ownerId }),
      service.store.getPreference(workspaceId, ownerId),
    ]);
    const captain = parsed.data.captainId
      ? captains.find((c) => c.id === parsed.data.captainId)
      : ((pref?.defaultCaptainId
          ? captains.find((c) => c.id === pref.defaultCaptainId)
          : undefined) ?? captains[0]);
    if (!captain) {
      throw new PierError('captain_not_found', '未找到可用的船长实例。', 404);
    }
    const { captainId: _ignoredCaptainId, ...input } = parsed.data;
    const result = await createCaptainSelfInboxItemForActor({
      service,
      captain,
      subject,
      input,
      createdBy: 'user_http',
      request: req,
    });
    return { ok: true, ...result };
  });

  api.post<{ Body: unknown }>('/plugins/captain/inbox/batch', async (req) => {
    const parsed = captainInboxBatchHttpBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new PierError(
        'invalid_request',
        `批量治理参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        400,
      );
    }
    const workspaceId = service.host.workspace().id;
    const ownerId = resolveOwnerId(service.host, req);
    const subject = captureRecoverableSubject(service.host, req);
    const captains = await service.store.listCaptains({ workspaceId, ownerId });
    if (parsed.data.captainId && !captains.some((c) => c.id === parsed.data.captainId)) {
      throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    return executeCaptainInboxBatch({
      service,
      ownerId,
      subject,
      captains,
      restrictedCaptainId: parsed.data.captainId,
      input: {
        action: parsed.data.action,
        itemIds: parsed.data.itemIds,
        matterId: parsed.data.matterId,
        states: parsed.data.states,
        reason: parsed.data.reason,
        learnScope: parsed.data.learnScope,
        note: parsed.data.note,
      },
      resolvedBy: 'user_http',
      request: req,
    });
  });

  api.get<{ Params: { id: string } }>('/plugins/captain/inbox/:id', async (req) => {
    const { captain, item } = await loadOwnedItemAndCaptain(service, req, req.params.id);
    const subject = captureRecoverableSubject(service.host, req);
    const detail = await getFullInboxItemDetailForActor({
      service,
      captain,
      subject,
      item,
      request: req,
    });
    return { item: detail };
  });

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/inbox/:id/handoff',
    async (req) => {
      const parsed = captainInboxHandoffHttpBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `转交参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, item } = await loadOwnedItemAndCaptain(service, req, req.params.id);
      const subject = captureRecoverableSubject(service.host, req);
      return handoffInboxItemForActor({
        service,
        captain,
        subject,
        item,
        input: parsed.data,
        origin: 'human',
        resolvedBy: 'user_http',
        request: req,
      });
    },
  );

  api.post<{ Params: { id: string }; Body: unknown }>(
    '/plugins/captain/inbox/:id/reopen',
    async (req) => {
      const parsed = reopenInboxBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new PierError('invalid_request', '退回待处理参数无效。', 400);
      }
      const { captain, item } = await loadOwnedItemAndCaptain(service, req, req.params.id);
      const subject = captureRecoverableSubject(service.host, req);
      const { item: reopened, note } = await reopenInboxItemForActor({
        service,
        captain,
        subject,
        item,
        input: parsed.data,
        resolvedBy: 'user_http',
        request: req,
      });
      return { ok: true, item: reopened, ...(note && { note }) };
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
      const parsed = dismissInboxBodySchema.safeParse(req.body ?? {});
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
