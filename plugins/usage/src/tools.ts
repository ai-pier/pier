import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import {
  buildUsageObservabilityPath,
  buildUsageSessionPath,
  buildUsageSummaryPath,
  buildUsageTimeseriesPath,
} from './client.ts';
import {
  USAGE_OBSERVABILITY_MAX_WEEKS,
  USAGE_OBSERVABILITY_MIN_WEEKS,
} from './observability-model.ts';
import { buildQuotaOverviewPath, buildSessionQuotaPath } from './quota-client.ts';
import {
  usageAccuracies,
  usageGranularities,
  usageGroupByValues,
  usageLimits,
  usageRangePresets,
  usageSplitByValues,
} from './model.ts';

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const filterFields = {
  range: z
    .enum(usageRangePresets)
    .optional()
    .describe('Preset time range: today, 7d, 30d, 90d, 365d, or all (default 30d).'),
  since: z
    .string()
    .max(64)
    .optional()
    .describe('Optional start ISO timestamp or relative window (e.g. 7d).'),
  until: z.string().max(64).optional().describe('Optional end ISO timestamp.'),
  tz: z.string().max(64).optional().describe('Optional IANA timezone (e.g. Asia/Shanghai, UTC).'),
  channel: z
    .string()
    .max(128)
    .optional()
    .describe('Filter by channel ID (e.g. native, provider:my-gw).'),
  runtime: z
    .string()
    .max(64)
    .optional()
    .describe('Filter by runtime ID (e.g. claude, codex, agy, agy-app).'),
  model: z.string().max(128).optional().describe('Filter by canonical or raw model name.'),
  device: z.string().max(128).optional().describe('Filter by device ID.'),
  project: z.string().max(256).optional().describe('Filter by normalized project key.'),
  includeSubagents: z.boolean().optional().describe('Include subagent token usage (default true).'),
  accuracy: z
    .enum(['all', ...usageAccuracies])
    .optional()
    .describe('Filter by accuracy: all, exact, or estimated.'),
};

const inputs = {
  usage_summary: z.strictObject({
    ...filterFields,
    groupBy: z
      .enum(usageGroupByValues)
      .optional()
      .describe('Grouping dimension: channel, runtime, model, device, project, or session.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(usageLimits.maxLimit)
      .optional()
      .describe('Maximum number of ranked groups to return (default 50).'),
  }),
  usage_timeseries: z.strictObject({
    ...filterFields,
    granularity: z
      .enum(usageGranularities)
      .optional()
      .describe('Bucket granularity: auto, hour, or day.'),
    splitBy: z
      .enum(usageSplitByValues)
      .optional()
      .describe('Optional stack split dimension: none, channel, runtime, model, or device.'),
    includeHeatmap: z
      .boolean()
      .optional()
      .describe('Include 53-week daily activity heatmap (default true).'),
  }),
  usage_observability: z.strictObject({
    weeks: z
      .number()
      .int()
      .min(USAGE_OBSERVABILITY_MIN_WEEKS)
      .max(USAGE_OBSERVABILITY_MAX_WEEKS)
      .optional()
      .describe('Number of Monday-aligned weeks to return (2..26, default 8).'),
    tz: filterFields.tz,
    device: filterFields.device,
    runtime: filterFields.runtime,
    channel: filterFields.channel,
    model: filterFields.model,
    includeSubagents: filterFields.includeSubagents,
    accuracy: filterFields.accuracy,
  }),
  usage_session: z.strictObject({
    sessionId: z.string().min(1).max(200).describe('Full Pier session ID.'),
    device: z.string().max(128).optional().describe('Optional device ID filter.'),
    includeSubagents: z
      .boolean()
      .optional()
      .describe('Include child subagent conversations in session totals (default true).'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe('Maximum recent calls to return (default 200).'),
  }),
  quota_read: z
    .strictObject({
      sessionId: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe(
          'Optional Pier session ID to read authorized quota attribution & view for one session.',
        ),
      deviceId: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe('Optional device ID filter when reading account quota overview.'),
    })
    .refine((value) => !(value.sessionId && value.deviceId), {
      message: 'Specify either sessionId or deviceId, not both.',
    }),
};

type ToolName = keyof typeof inputs;

const metadata: Record<
  ToolName,
  { title: string; description: string; exposure?: 'eager' | 'deferred' }
> = {
  usage_summary: {
    title: 'Multi-Channel Token Usage Summary',
    description:
      'Read aggregated exact token usage across channels, runtimes, models, devices, projects, and sessions, including cache hit rate and daily pace.',
  },
  usage_timeseries: {
    title: 'Token Usage Time Series & Heatmap',
    description:
      'Read hourly or daily token usage time series optionally split by channel/runtime/model/device, plus a 53-week daily activity heatmap.',
  },
  usage_observability: {
    title: 'Weekly Cache & Input Efficiency Observability',
    description:
      'Read passive weekly cache hit rate trends, average total vs uncached input tokens per call, and 7-day channel x runtime x model efficiency comparison.',
    exposure: 'deferred',
  },
  usage_session: {
    title: 'Single Session Token Usage',
    description:
      'Read token usage breakdown by channel, model, subagents, and recent calls for a specific authorized session.',
  },
  quota_read: {
    title: 'Read-Only Account & Session Quota',
    description:
      'Read authorized cached/passive account quota windows across devices or for a specific session. Strictly read-only: never triggers active upstream vendor refresh.',
  },
};

export const usageTools: PluginAgentToolDefinition[] = (Object.keys(inputs) as ToolName[]).map(
  (name) => {
    const schema = inputs[name];
    const info = metadata[name];
    return {
      name,
      title: info.title,
      description: info.description,
      access: 'read',
      ...(info.exposure && { exposure: info.exposure }),
      annotations: { ...readOnlyAnnotations },
      inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
      handler(args, ctx) {
        const parsed = schema.safeParse(args);
        if (!parsed.success) {
          throw new PierError('invalid_request', 'Invalid usage tool arguments', 400);
        }
        let url: string;
        if (name === 'usage_summary') {
          url = buildUsageSummaryPath(parsed.data as z.infer<typeof inputs.usage_summary>);
        } else if (name === 'usage_timeseries') {
          url = buildUsageTimeseriesPath(parsed.data as z.infer<typeof inputs.usage_timeseries>);
        } else if (name === 'usage_observability') {
          url = buildUsageObservabilityPath(
            parsed.data as z.infer<typeof inputs.usage_observability>,
          );
        } else if (name === 'quota_read') {
          const data = parsed.data as z.infer<typeof inputs.quota_read>;
          url = data.sessionId
            ? buildSessionQuotaPath(data.sessionId)
            : buildQuotaOverviewPath(data.deviceId);
        } else {
          const data = parsed.data as z.infer<typeof inputs.usage_session>;
          url = buildUsageSessionPath(data.sessionId, {
            device: data.device,
            includeSubagents: data.includeSubagents,
            limit: data.limit,
          });
        }
        return ctx.request({ method: 'GET', url });
      },
    };
  },
);
