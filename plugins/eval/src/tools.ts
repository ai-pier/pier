import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';

export const evalTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'eval_presets',
    title: 'List Eval Presets & Scenarios',
    description:
      'List built-in Quick/Standard/Full evaluation presets, 15 coordinator scenarios (N1-N5, S1-S7, C1-C3), W1-W4 worker tracks, and auto-discovered providers.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeProviders: { type: 'boolean' },
      },
    },
    annotations: {
      title: 'List Eval Presets & Scenarios',
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(args, ctx) {
      const presets = await ctx.request({ method: 'GET', url: '/api/plugins/eval/presets' });
      if (args.includeProviders === true) {
        const providers = await ctx.request({ method: 'GET', url: '/api/plugins/eval/providers' });
        return {
          ...(presets as Record<string, unknown>),
          ...(providers as Record<string, unknown>),
        };
      }
      return presets;
    },
  },
  {
    name: 'eval_runs_list',
    title: 'List Evaluation Runs',
    description: 'List recent persisted model evaluation runs with completion counters and status.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    annotations: {
      title: 'List Evaluation Runs',
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(args, ctx) {
      const limit = typeof args.limit === 'number' ? `?limit=${args.limit}` : '';
      return ctx.request({ method: 'GET', url: `/api/plugins/eval/runs${limit}` });
    },
  },
  {
    name: 'eval_run_get',
    title: 'Get Evaluation Run Detail & Report',
    description:
      'Inspect a specific evaluation run including unit telemetry matrix and optionally its two-tier Value vs Performance report.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        includeReport: { type: 'boolean' },
      },
    },
    annotations: {
      title: 'Get Evaluation Run Detail',
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(args, ctx) {
      const runId = encodeURIComponent(String(args.runId ?? ''));
      const detail = await ctx.request({ method: 'GET', url: `/api/plugins/eval/runs/${runId}` });
      if (args.includeReport !== false) {
        const report = await ctx.request({
          method: 'GET',
          url: `/api/plugins/eval/runs/${runId}/report`,
        });
        return { ...(detail as Record<string, unknown>), ...(report as Record<string, unknown>) };
      }
      return detail;
    },
  },
  {
    name: 'eval_run_start',
    title: 'Start Model Evaluation Run',
    description:
      'Launch a Quick, Standard, or Full evaluation run (defaults to offline dry-run unless mode="live" is explicitly specified).',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['subjects'],
      properties: {
        name: { type: 'string' },
        preset: { type: 'string', enum: ['quick', 'standard', 'full'] },
        mode: { type: 'string', enum: ['dry-run', 'live'] },
        baselineSubjectId: { type: 'string' },
        subjects: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['id', 'label', 'providerId', 'harness', 'model'],
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              providerId: { type: 'string' },
              harness: { type: 'string', enum: ['codex', 'claude', 'generic'] },
              model: { type: 'string' },
              effort: { type: 'string', enum: ['low', 'medium', 'high'] },
              isBaseline: { type: 'boolean' },
            },
          },
        },
      },
    },
    annotations: {
      title: 'Start Model Evaluation Run',
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async handler(args, ctx) {
      return ctx.request({
        method: 'POST',
        url: '/api/plugins/eval/runs',
        payload: args,
      });
    },
  },
  {
    name: 'eval_run_cancel',
    title: 'Cancel Active Evaluation Run',
    description: 'Safely cancel a running evaluation and keep completed unit records intact.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
      },
    },
    annotations: {
      title: 'Cancel Active Evaluation Run',
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(args, ctx) {
      const runId = encodeURIComponent(String(args.runId ?? ''));
      return ctx.request({
        method: 'POST',
        url: `/api/plugins/eval/runs/${runId}/cancel`,
      });
    },
  },
  {
    name: 'eval_apply_profiles',
    title: 'Apply Recommended Dispatch Profiles',
    description:
      'Preview and apply a tier through Matters. Obtain explicit user consent (confirm: true) to enable experiments if needed and proceed with unverified logins. Existing roles are protected by default. Without Matters, only JSON is exported.',
    access: 'read-write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runId', 'tier', 'confirm'],
      properties: {
        runId: { type: 'string' },
        tier: { type: 'string', enum: ['cost_efficient', 'high_performance'] },
        confirm: { type: 'boolean' },
        preserveExisting: { type: 'boolean' },
      },
    },
    annotations: {
      title: 'Apply Recommended Dispatch Profiles',
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async handler(args, ctx) {
      const runId = encodeURIComponent(String(args.runId ?? ''));
      return ctx.request({
        method: 'POST',
        url: `/api/plugins/eval/runs/${runId}/apply-profiles`,
        payload: {
          tier: args.tier,
          confirm: args.confirm,
          preserveExisting: args.preserveExisting ?? true,
        },
      });
    },
  },
];
