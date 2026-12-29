import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { briefingBuckets, briefingItemStatuses, briefingPriorities } from './model.ts';

export const briefingTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'briefing_status',
    title: 'Briefing Status',
    description:
      'Inspect Coordinator Inbox counts, queue batching status, coordinator instances, and schedule configuration.',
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
    name: 'briefing_triage_apply',
    title: 'Apply Coordinator Triage Decisions',
    description:
      'Submit structured triage classifications (action_needed, review, filtered, auto_handled) for a batch of inbox messageIds.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['decisions'],
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
        batchId: { type: 'string', minLength: 1, maxLength: 128 },
        decisions: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['messageId', 'bucket'],
            properties: {
              messageId: { type: 'string', minLength: 1, maxLength: 128 },
              bucket: { type: 'string', enum: [...briefingBuckets] },
              title: { type: 'string', minLength: 1, maxLength: 180 },
              summary: { type: 'string', minLength: 1, maxLength: 1200 },
              reason: { type: 'string', maxLength: 400 },
              suggestedOptions: {
                type: 'array',
                maxItems: 6,
                items: { type: 'string', minLength: 1, maxLength: 240 },
              },
            },
          },
        },
        autoHandled: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['action', 'summary'],
            properties: {
              messageId: { type: 'string', maxLength: 128 },
              sessionId: { type: 'string', maxLength: 256 },
              action: { type: 'string', minLength: 1, maxLength: 120 },
              summary: { type: 'string', minLength: 1, maxLength: 1200 },
              requestId: { type: 'string', maxLength: 128 },
            },
          },
        },
      },
    },
    async handler(args, ctx) {
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/briefing/triage/apply',
        payload: args,
      });
    },
  },
  {
    name: 'briefing_triage_flush',
    title: 'Flush Triage Queue Immediately',
    description: 'Skip debounce and flush queued lead messages to the coordinator immediately.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    async handler(args, ctx) {
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/briefing/triage/flush',
        payload: args,
      });
    },
  },
  {
    name: 'briefing_rules_list',
    title: 'List Inbox Filter Rules',
    description: 'List all priority-ordered Coordinator Inbox filter rules for the current owner.',
    access: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true },
    async handler(_args, ctx) {
      return ctx.request({ method: 'GET', url: '/api/plugins/briefing/rules' });
    },
  },
  {
    name: 'briefing_rules_explain',
    title: 'Explain Inbox Filter Rule Match',
    description: 'Evaluate which inbox filter rule matches a candidate lead message and why.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 256 },
        sessionTitle: { type: 'string', maxLength: 240 },
        eventType: { type: 'string', enum: ['turn.completed', 'turn.failed'] },
        text: { type: 'string', maxLength: 16384 },
        agent: { type: 'string', maxLength: 64 },
        deviceId: { type: 'string', maxLength: 128 },
        cwd: { type: 'string', maxLength: 1024 },
        groupId: { type: 'string', maxLength: 256 },
        role: { type: 'string', enum: ['lead', 'managed_child', 'member'] },
        isManagedChild: { type: 'boolean' },
      },
    },
    annotations: { readOnlyHint: true },
    async handler(args, ctx) {
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/briefing/rules/explain',
        payload: args,
      });
    },
  },
  {
    name: 'briefing_coordinator_list',
    title: 'List Briefing Coordinators',
    description: 'List all configured Briefing Coordinator instances for the current owner.',
    access: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true },
    async handler(_args, ctx) {
      return ctx.request({ method: 'GET', url: '/api/plugins/briefing/coordinators' });
    },
  },
  {
    name: 'briefing_list',
    title: 'List Coordinator Inbox Items',
    description:
      'List Coordinator Inbox items filtered by coordinatorId, bucket (action_needed/review/filtered/auto_handled), status, priority, or session.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
        bucket: { type: 'string', enum: [...briefingBuckets, 'all'] },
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
      if (typeof args.bucket === 'string') params.set('bucket', args.bucket);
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
    title: 'Resolve Inbox Item',
    description: 'Mark a Coordinator Inbox item as resolved with an optional note.',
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
    title: 'Dispatch Reply to Inbox Item Session',
    description:
      'Send a user reply directly to the original lead session with idempotent requestId and auto-resolve the item.',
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
        url: `/api/plugins/briefing/items/${encodeURIComponent(id)}/agent-reply`,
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
    description: 'Persist a coordinator-synthesized inbox card with suggested options.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['dedupeKey', 'sessionId', 'priority', 'title', 'summary'],
      properties: {
        coordinatorId: { type: 'string', minLength: 1, maxLength: 128 },
        dedupeKey: { type: 'string', minLength: 1, maxLength: 256 },
        sessionId: { type: 'string', minLength: 1, maxLength: 256 },
        bucket: { type: 'string', enum: [...briefingBuckets] },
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
      'Record an auditable log entry when a Coordinator auto-handles a message under explicit policy memory.',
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
        url: '/api/plugins/briefing/audits/agent',
        payload: args,
      });
    },
  },
  {
    name: 'briefing_memory_list',
    title: 'List Coordinator Policy Memories',
    description: 'Read persisted policy memories for a coordinator instance.',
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
    description: 'Create or update a persistent policy memory entry for a coordinator instance.',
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
