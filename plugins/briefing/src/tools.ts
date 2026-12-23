import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { briefingPriorities, briefingItemStatuses } from './model.ts';

export const briefingTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'briefing_status',
    title: 'Briefing Status',
    description:
      'Inspect the Needs-You queue counts, multi-coordinator instances, onboarding hint, digest status/errors, and schedule configuration.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    annotations: { readOnlyHint: true },
    async handler(args, ctx) {
      const qs =
        typeof args.coordinatorId === 'string' && args.coordinatorId.trim()
          ? `?coordinatorId=${encodeURIComponent(args.coordinatorId.trim())}`
          : '';
      return ctx.request({ method: 'GET', url: `/api/plugins/briefing/status${qs}` });
    },
  },
  {
    name: 'briefing_coordinator_list',
    title: 'List Briefing Coordinators',
    description: 'List all configured Briefing Coordinator instances for the current owner.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: { readOnlyHint: true },
    async handler(_args, ctx) {
      return ctx.request({ method: 'GET', url: '/api/plugins/briefing/coordinators' });
    },
  },
  {
    name: 'briefing_onboarding_dismiss',
    title: 'Dismiss Briefing Onboarding Hint',
    description: 'Persistently dismiss the progressive multi-group coordinator onboarding hint.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    async handler(_args, ctx) {
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/briefing/onboarding/dismiss',
        payload: {},
      });
    },
  },
  {
    name: 'briefing_list',
    title: 'List Briefing Items',
    description:
      'List Needs-You queue items filtered by coordinatorId, status, priority (urgent/review/failed/digest), source, or group.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
        status: { type: 'string', enum: [...briefingItemStatuses, 'all'] },
        priority: { type: 'string', enum: [...briefingPriorities] },
        groupId: { type: 'string' },
        sessionId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    annotations: { readOnlyHint: true },
    async handler(args, ctx) {
      const params = new URLSearchParams();
      if (typeof args.coordinatorId === 'string' && args.coordinatorId.trim()) {
        params.set('coordinatorId', args.coordinatorId.trim());
      }
      if (typeof args.status === 'string') params.set('status', args.status);
      if (typeof args.priority === 'string') params.set('priority', args.priority);
      if (typeof args.groupId === 'string') params.set('groupId', args.groupId);
      if (typeof args.sessionId === 'string') params.set('sessionId', args.sessionId);
      if (typeof args.limit === 'number') params.set('limit', String(args.limit));
      const qs = params.toString();
      return ctx.request({
        method: 'GET',
        url: `/api/plugins/briefing/items${qs ? `?${qs}` : ''}`,
      });
    },
  },
  {
    name: 'briefing_resolve',
    title: 'Resolve Briefing Item',
    description: 'Mark a briefing queue item as resolved with an optional note.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1 },
        note: { type: 'string', maxLength: 500 },
      },
    },
    async handler(args, ctx) {
      const id = String(args.id);
      return ctx.request({
        method: 'POST',
        url: `/api/plugins/briefing/items/${encodeURIComponent(id)}/resolve`,
        payload: typeof args.note === 'string' ? { note: args.note } : {},
      });
    },
  },
  {
    name: 'briefing_dispatch_reply',
    title: 'Dispatch Reply to Briefing Item Session',
    description:
      'Send a user decision or coordinator batch instruction directly to the briefing item target session with idempotent requestId and auto-resolve the item.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'text'],
      properties: {
        id: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1, maxLength: 8000 },
        requestId: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    async handler(args, ctx) {
      const id = String(args.id);
      return ctx.request({
        method: 'POST',
        url: `/api/plugins/briefing/items/${encodeURIComponent(id)}/reply`,
        payload: {
          text: String(args.text),
          ...(typeof args.requestId === 'string' && { requestId: args.requestId }),
        },
      });
    },
  },
  {
    name: 'briefing_upsert_item',
    title: 'Upsert Coordinator Briefing Item',
    description:
      'Persist a coordinator-synthesized briefing card (urgent, review, failed, or digest) with suggested options.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['dedupeKey', 'sessionId', 'priority', 'title', 'summary'],
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
        dedupeKey: { type: 'string', minLength: 1, maxLength: 256 },
        sessionId: { type: 'string', minLength: 1, maxLength: 256 },
        priority: { type: 'string', enum: [...briefingPriorities] },
        reason: { type: 'string', maxLength: 80 },
        title: { type: 'string', minLength: 1, maxLength: 180 },
        summary: { type: 'string', minLength: 1, maxLength: 1200 },
        suggestedOptions: {
          type: 'array',
          maxItems: 6,
          items: { type: 'string', minLength: 1, maxLength: 240 },
        },
        recommendedAction: { type: 'string', maxLength: 280 },
      },
    },
    async handler(args, ctx) {
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/briefing/items/upsert',
        payload: args,
      });
    },
  },
  {
    name: 'briefing_audit_record',
    title: 'Record Coordinator Auto-Handled Audit',
    description:
      'Record an auditable log entry when a Briefing Coordinator auto-advances a routine task under explicit policy memory.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'summary'],
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
        sessionId: { type: 'string', maxLength: 256 },
        sessionTitle: { type: 'string', maxLength: 180 },
        action: { type: 'string', minLength: 1, maxLength: 120 },
        summary: { type: 'string', minLength: 1, maxLength: 1200 },
        requestId: { type: 'string', maxLength: 128 },
      },
    },
    async handler(args, ctx) {
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/briefing/audits',
        payload: args,
      });
    },
  },
  {
    name: 'briefing_memory_list',
    title: 'List Coordinator Policy Memories',
    description:
      'Read persisted policy memories for a coordinator instance (auto-resolved from caller session if omitted).',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    annotations: { readOnlyHint: true },
    async handler(args, ctx) {
      const qs =
        typeof args.coordinatorId === 'string' && args.coordinatorId.trim()
          ? `?coordinatorId=${encodeURIComponent(args.coordinatorId.trim())}`
          : '';
      return ctx.request({ method: 'GET', url: `/api/plugins/briefing/memories${qs}` });
    },
  },
  {
    name: 'briefing_memory_upsert',
    title: 'Upsert Coordinator Policy Memory',
    description:
      'Create or update a persistent policy memory entry for a coordinator instance (e.g. auto-advance rules, escalation boundaries, quiet hours).',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['key', 'title', 'content'],
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
        key: { type: 'string', minLength: 1, maxLength: 64 },
        title: { type: 'string', minLength: 1, maxLength: 120 },
        content: { type: 'string', minLength: 1, maxLength: 4000 },
      },
    },
    async handler(args, ctx) {
      const key = String(args.key);
      return ctx.request({
        method: 'PUT',
        url: `/api/plugins/briefing/memories/${encodeURIComponent(key)}`,
        payload: {
          ...(typeof args.coordinatorId === 'string' &&
            args.coordinatorId.trim() && { coordinatorId: args.coordinatorId.trim() }),
          title: String(args.title),
          content: String(args.content),
          updatedBy: 'coordinator',
        },
      });
    },
  },
  {
    name: 'briefing_memory_delete',
    title: 'Delete Coordinator Policy Memory',
    description: 'Remove a policy memory entry by key for a coordinator instance.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['key'],
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
        key: { type: 'string', minLength: 1, maxLength: 64 },
      },
    },
    async handler(args, ctx) {
      const key = String(args.key);
      const qs =
        typeof args.coordinatorId === 'string' && args.coordinatorId.trim()
          ? `?coordinatorId=${encodeURIComponent(args.coordinatorId.trim())}`
          : '';
      return ctx.request({
        method: 'DELETE',
        url: `/api/plugins/briefing/memories/${encodeURIComponent(key)}${qs}`,
      });
    },
  },
];
