import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  briefingAuditCreateSchema,
  briefingChatSchema,
  briefingConfigPatchSchema,
  briefingCoordinatorCreateSchema,
  briefingDigestTriggerSchema,
  briefingItemStatuses,
  briefingMemoryUpsertSchema,
  briefingPriorities,
  briefingReplySchema,
  briefingResolveSchema,
  briefingSnoozeSchema,
  briefingSources,
  briefingUpsertItemSchema,
  type BriefingItemStatus,
  type BriefingPriority,
  type BriefingSource,
} from './model.ts';
import type { BriefingService } from './service.ts';

function parseBody<T>(
  schema: {
    safeParse(
      v: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ message: string }> } };
  },
  body: unknown,
): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => i.message).join('; ') || 'Invalid request body';
    throw new PierError('invalid_request', msg, 400);
  }
  return parsed.data;
}

export function registerBriefingRoutes(api: FastifyInstance, service: BriefingService): void {
  api.get('/plugins/briefing/status', async (req) => {
    return service.getStatus(req);
  });

  api.get<{
    Querystring: {
      status?: string;
      priority?: string;
      source?: string;
      groupId?: string;
      sessionId?: string;
      limit?: string;
    };
  }>('/plugins/briefing/items', async (req) => {
    const rawStatus = req.query.status?.trim();
    let statuses: BriefingItemStatus[] = ['open', 'snoozed'];
    if (rawStatus) {
      if (rawStatus === 'all') {
        statuses = [...briefingItemStatuses];
      } else {
        const parsed = rawStatus
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        for (const s of parsed) {
          if (!briefingItemStatuses.includes(s as BriefingItemStatus)) {
            throw new PierError('invalid_request', `Invalid status filter: ${s}`, 400);
          }
        }
        statuses = parsed as BriefingItemStatus[];
      }
    }
    const priority = req.query.priority?.trim();
    if (priority && !briefingPriorities.includes(priority as BriefingPriority)) {
      throw new PierError('invalid_request', `Invalid priority filter: ${priority}`, 400);
    }
    const source = req.query.source?.trim();
    if (source && !briefingSources.includes(source as BriefingSource)) {
      throw new PierError('invalid_request', `Invalid source filter: ${source}`, 400);
    }
    const limit = req.query.limit ? Number.parseInt(req.query.limit, 10) : 100;
    if (!Number.isFinite(limit) || limit < 1) {
      throw new PierError('invalid_request', 'Invalid limit parameter', 400);
    }

    const items = await service.listItems(req, {
      statuses,
      ...(priority && { priority: priority as BriefingPriority }),
      ...(source && { source: source as BriefingSource }),
      ...(req.query.groupId?.trim() && { groupId: req.query.groupId.trim() }),
      ...(req.query.sessionId?.trim() && { sessionId: req.query.sessionId.trim() }),
      limit,
    });
    return { items };
  });

  api.post('/plugins/briefing/items/upsert', async (req) => {
    const data = parseBody(briefingUpsertItemSchema, req.body);
    const item = await service.upsertCoordinatorItem(req, data);
    return { item };
  });

  api.post<{ Params: { id: string } }>('/plugins/briefing/items/:id/reply', async (req) => {
    const data = parseBody(briefingReplySchema, req.body);
    return service.replyToItem(req, req.params.id, data.text, data.requestId);
  });

  api.post<{ Params: { id: string } }>('/plugins/briefing/items/:id/resolve', async (req) => {
    const data = parseBody(briefingResolveSchema, req.body);
    const item = await service.resolveItem(req, req.params.id, data.note);
    return { item };
  });

  api.post<{ Params: { id: string } }>('/plugins/briefing/items/:id/snooze', async (req) => {
    const data = parseBody(briefingSnoozeSchema, req.body);
    const item = await service.snoozeItem(req, req.params.id, data);
    return { item };
  });

  api.post<{ Params: { id: string } }>('/plugins/briefing/items/:id/dismiss', async (req) => {
    const item = await service.dismissItem(req, req.params.id);
    return { item };
  });

  api.post('/plugins/briefing/digest', async (req) => {
    const data = parseBody(briefingDigestTriggerSchema, req.body);
    return service.triggerDigest(req, data.force ?? true);
  });

  api.post('/plugins/briefing/coordinator/chat', async (req) => {
    const data = parseBody(briefingChatSchema, req.body);
    return service.sendCoordinatorChat(req, data.text, data.requestId);
  });

  api.post('/plugins/briefing/coordinator/create', async (req) => {
    const data = parseBody(briefingCoordinatorCreateSchema, req.body);
    return service.createCoordinatorSession(req, data);
  });

  api.get('/plugins/briefing/config', async (req) => {
    return service.getConfig(req);
  });

  api.patch('/plugins/briefing/config', async (req) => {
    const data = parseBody(briefingConfigPatchSchema, req.body);
    const config = await service.updateConfig(req, data);
    return { config };
  });

  api.get('/plugins/briefing/memories', async (req) => {
    const memories = await service.listMemories(req);
    return { memories };
  });

  api.put<{ Params: { key: string } }>('/plugins/briefing/memories/:key', async (req) => {
    const data = parseBody(briefingMemoryUpsertSchema, req.body);
    const memory = await service.upsertMemory(req, req.params.key, data);
    return { memory };
  });

  api.delete<{ Params: { key: string } }>('/plugins/briefing/memories/:key', async (req) => {
    return service.deleteMemory(req, req.params.key);
  });

  api.get<{ Querystring: { limit?: string } }>('/plugins/briefing/audits', async (req) => {
    const limit = req.query.limit ? Number.parseInt(req.query.limit, 10) : 50;
    const audits = await service.listAudits(req, Number.isFinite(limit) && limit > 0 ? limit : 50);
    return { audits };
  });

  api.post('/plugins/briefing/audits', async (req) => {
    const data = parseBody(briefingAuditCreateSchema, req.body);
    const audit = await service.recordAudit(req, data);
    return { audit };
  });
}
