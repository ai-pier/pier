import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  briefingAuditCreateSchema,
  briefingBucketPatchSchema,
  briefingBuckets,
  briefingChatSchema,
  briefingConfigPatchSchema,
  briefingCoordinatorCreateSchema,
  briefingCoordinatorInstanceCreateSchema,
  briefingCoordinatorInstancePatchSchema,
  briefingDigestTriggerSchema,
  briefingItemStatuses,
  briefingMemoryUpsertSchema,
  briefingPriorities,
  briefingReplySchema,
  briefingResolveSchema,
  briefingSnoozeSchema,
  briefingSources,
  briefingUpsertItemSchema,
  briefingVisibilitySchema,
  inboxFilterRuleCreateSchema,
  inboxFilterRulePatchSchema,
  inboxRuleExplainRequestSchema,
  markReviewDoneRequestSchema,
  triageBatchPayloadSchema,
  triageFlushRequestSchema,
  type BriefingBucket,
  type BriefingItemStatus,
  type BriefingPriority,
  type BriefingSource,
} from './model.ts';
import type { BriefingService } from './service.ts';

const STRICT_INT_RE = /^\d+$/;

function singleQueryString(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    throw new PierError('invalid_request', `Duplicate query parameter: ${field}`, 400);
  }
  if (typeof raw !== 'string') {
    throw new PierError('invalid_request', `Invalid query parameter: ${field}`, 400);
  }
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function parseStrictQueryInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const s = singleQueryString(raw, field);
  if (s === undefined) return fallback;
  if (!STRICT_INT_RE.test(s)) {
    throw new PierError('invalid_request', `Invalid ${field} parameter`, 400);
  }
  const num = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new PierError('invalid_request', `Invalid ${field} parameter`, 400);
  }
  return num;
}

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
  api.get<{ Querystring: Record<string, unknown> }>('/plugins/briefing/status', async (req) => {
    const coordinatorId = singleQueryString(req.query.coordinatorId, 'coordinatorId');
    return service.getStatus(req, coordinatorId);
  });

  api.get('/plugins/briefing/coordinators', async (req) => service.listCoordinators(req));

  api.post('/plugins/briefing/coordinators', async (req) => {
    const data = parseBody(briefingCoordinatorInstanceCreateSchema, req.body);
    return service.createCoordinator(req, data);
  });

  api.get<{ Params: { id: string } }>('/plugins/briefing/coordinators/:id', async (req) =>
    service.getCoordinator(req, req.params.id),
  );

  api.patch<{ Params: { id: string } }>('/plugins/briefing/coordinators/:id', async (req) => {
    const data = parseBody(briefingCoordinatorInstancePatchSchema, req.body);
    return service.updateCoordinator(req, req.params.id, data);
  });

  api.delete<{ Params: { id: string } }>('/plugins/briefing/coordinators/:id', async (req) =>
    service.deleteCoordinator(req, req.params.id),
  );

  // Inbox filter rules
  api.get('/plugins/briefing/rules', async (req) => service.listInboxRules(req));

  api.post('/plugins/briefing/rules', async (req) => {
    const data = parseBody(inboxFilterRuleCreateSchema, req.body);
    return service.createInboxRule(req, data);
  });

  api.patch<{ Params: { id: string } }>('/plugins/briefing/rules/:id', async (req) => {
    const data = parseBody(inboxFilterRulePatchSchema, req.body);
    return service.updateInboxRule(req, req.params.id, data);
  });

  api.delete<{ Params: { id: string } }>('/plugins/briefing/rules/:id', async (req) =>
    service.deleteInboxRule(req, req.params.id),
  );

  api.post('/plugins/briefing/rules/explain', async (req) => {
    const data = parseBody(inboxRuleExplainRequestSchema, req.body);
    return service.explainInboxRule(req, data);
  });

  // Triage queue controls
  api.post('/plugins/briefing/triage/flush', async (req) => {
    const data = parseBody(triageFlushRequestSchema, req.body);
    return service.flushTriageQueue(req, data.coordinatorId);
  });

  api.post('/plugins/briefing/triage/apply', async (req) => {
    const data = parseBody(triageBatchPayloadSchema, req.body);
    return service.applyTriageDecisions(req, data);
  });

  api.post<{ Params: { id: string } }>('/plugins/briefing/triage/retry/:id', async (req) =>
    service.retryTriageItem(req, req.params.id),
  );

  api.post('/plugins/briefing/onboarding/dismiss', async (req) =>
    service.dismissOnboardingHint(req),
  );

  api.post('/plugins/briefing/onboarding/activate', async (req) => service.activateOverview(req));

  api.post('/plugins/briefing/onboarding/visibility', async (req) => {
    const data = parseBody(briefingVisibilitySchema, req.body);
    return service.setOverviewVisibility(req, data.enabled);
  });

  api.post('/plugins/briefing/onboarding/reset-hint', async (req) =>
    service.resetOnboardingHint(req),
  );

  api.get<{ Querystring: Record<string, unknown> }>('/plugins/briefing/items', async (req) => {
    const rawStatus = singleQueryString(req.query.status, 'status');
    let statuses: BriefingItemStatus[] | undefined = ['open', 'snoozed'];
    let activeOnly = false;
    if (rawStatus) {
      if (rawStatus === 'active') {
        statuses = undefined;
        activeOnly = true;
      } else if (rawStatus === 'all') {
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
    const rawBucket = singleQueryString(req.query.bucket, 'bucket');
    let buckets: BriefingBucket[] | undefined;
    if (rawBucket && rawBucket !== 'all') {
      const parsed = rawBucket
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const b of parsed) {
        if (!briefingBuckets.includes(b as BriefingBucket)) {
          throw new PierError('invalid_request', `Invalid bucket filter: ${b}`, 400);
        }
      }
      buckets = parsed as BriefingBucket[];
    }
    const priority = singleQueryString(req.query.priority, 'priority');
    if (priority && !briefingPriorities.includes(priority as BriefingPriority)) {
      throw new PierError('invalid_request', `Invalid priority filter: ${priority}`, 400);
    }
    const source = singleQueryString(req.query.source, 'source');
    if (source && !briefingSources.includes(source as BriefingSource)) {
      throw new PierError('invalid_request', `Invalid source filter: ${source}`, 400);
    }
    const limit = parseStrictQueryInt(req.query.limit, 'limit', 1, 200, 100);
    const offset = parseStrictQueryInt(req.query.offset, 'offset', 0, 100_000, 0);
    const coordinatorId = singleQueryString(req.query.coordinatorId, 'coordinatorId');
    const groupId = singleQueryString(req.query.groupId, 'groupId');
    const sessionId = singleQueryString(req.query.sessionId, 'sessionId');

    const items = await service.listItems(req, {
      ...(coordinatorId && { coordinatorId }),
      ...(statuses && { statuses }),
      ...(activeOnly && { activeOnly: true }),
      ...(buckets && { buckets }),
      ...(priority && { priority: priority as BriefingPriority }),
      ...(source && { source: source as BriefingSource }),
      ...(groupId && { groupId }),
      ...(sessionId && { sessionId }),
      limit,
      ...(offset > 0 && { offset }),
    });
    return { items };
  });

  api.post('/plugins/briefing/items/upsert', async (req) => {
    const data = parseBody(briefingUpsertItemSchema, req.body);
    const item = await service.upsertCoordinatorItem(req, data);
    return { item };
  });

  api.post('/plugins/briefing/items/mark-review-done', async (req) => {
    const data = parseBody(markReviewDoneRequestSchema, req.body);
    return service.markReviewDone(req, data.coordinatorId);
  });

  api.patch<{ Params: { id: string } }>('/plugins/briefing/items/:id/bucket', async (req) => {
    const data = parseBody(briefingBucketPatchSchema, req.body);
    const item = await service.updateItemBucket(req, req.params.id, data.bucket, data.reason);
    return { item };
  });

  api.post<{ Params: { id: string } }>('/plugins/briefing/items/:id/reply', async (req) => {
    const data = parseBody(briefingReplySchema, req.body);
    return service.replyToItem(req, req.params.id, data.text, data.requestId);
  });

  api.post<{ Params: { id: string } }>('/plugins/briefing/items/:id/agent-reply', async (req) => {
    const data = parseBody(briefingReplySchema, req.body);
    return service.replyToItem(req, req.params.id, data.text, data.requestId, {
      forceAgentAuth: true,
    });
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
    return service.triggerDigest(req, {
      force: data.force ?? true,
      ...(data.coordinatorId && { coordinatorId: data.coordinatorId }),
    });
  });

  api.post('/plugins/briefing/coordinator/chat', async (req) => {
    const data = parseBody(briefingChatSchema, req.body);
    return service.sendCoordinatorChat(req, data.text, {
      ...(data.requestId && { requestId: data.requestId }),
      ...(data.coordinatorId && { coordinatorId: data.coordinatorId }),
    });
  });

  api.post('/plugins/briefing/coordinator/create', async (req) => {
    const data = parseBody(briefingCoordinatorCreateSchema, req.body);
    return service.createCoordinatorSession(req, data);
  });

  api.get<{ Querystring: Record<string, unknown> }>('/plugins/briefing/config', async (req) => {
    const coordinatorId = singleQueryString(req.query.coordinatorId, 'coordinatorId');
    return service.getConfig(req, coordinatorId);
  });

  api.patch('/plugins/briefing/config', async (req) => {
    const data = parseBody(briefingConfigPatchSchema, req.body);
    const config = await service.updateConfig(req, data);
    return { config };
  });

  api.get<{ Querystring: Record<string, unknown> }>('/plugins/briefing/memories', async (req) => {
    const coordinatorId = singleQueryString(req.query.coordinatorId, 'coordinatorId');
    const memories = await service.listMemories(req, coordinatorId);
    return { memories };
  });

  api.put<{ Params: { key: string }; Querystring: Record<string, unknown> }>(
    '/plugins/briefing/memories/:key',
    async (req) => {
      const data = parseBody(briefingMemoryUpsertSchema, req.body);
      const coordinatorId =
        data.coordinatorId ?? singleQueryString(req.query.coordinatorId, 'coordinatorId');
      const memory = await service.upsertMemory(req, req.params.key, {
        ...data,
        ...(coordinatorId && { coordinatorId }),
      });
      return { memory };
    },
  );

  api.delete<{ Params: { key: string }; Querystring: Record<string, unknown> }>(
    '/plugins/briefing/memories/:key',
    async (req) => {
      const coordinatorId = singleQueryString(req.query.coordinatorId, 'coordinatorId');
      return service.deleteMemory(req, req.params.key, coordinatorId);
    },
  );

  api.get<{ Querystring: Record<string, unknown> }>('/plugins/briefing/audits', async (req) => {
    const limit = parseStrictQueryInt(req.query.limit, 'limit', 1, 200, 50);
    const coordinatorId = singleQueryString(req.query.coordinatorId, 'coordinatorId');
    const audits = await service.listAudits(req, limit, coordinatorId);
    return { audits };
  });

  api.post('/plugins/briefing/audits', async (req) => {
    const data = parseBody(briefingAuditCreateSchema, req.body);
    const audit = await service.recordAudit(req, data);
    return { audit };
  });

  api.post('/plugins/briefing/audits/agent', async (req) => {
    const data = parseBody(briefingAuditCreateSchema, req.body);
    const audit = await service.recordAudit(req, data, { forceAgentAuth: true });
    return { audit };
  });
}
